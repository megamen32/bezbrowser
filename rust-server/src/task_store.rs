//! SQLite and wake-ups are the task runtime's effect adapters.
use crate::task_policy::{
    PAGE_SIZE, cancellation_phase, error, interrupted, modern_view, page, relate,
    storage_interrupted,
};
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs::{File, OpenOptions},
    os::unix::fs::OpenOptionsExt,
    path::Path,
    sync::Mutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{broadcast, watch};

type Outcome = Result<Value, Value>;

pub struct Store {
    db: Mutex<Connection>,
    changed: watch::Sender<bool>,
    updates: broadcast::Sender<(String, String)>,
    // When the disk cannot take a final write after bounded retries, expose
    // the failure to this exact task's owner until restart/expiry. A restart
    // still uses the durable queued/dispatched recovery rule.
    failures: Mutex<BTreeMap<(String, String), (Option<i64>, Value)>>,
    _state_lock: File,
}

const SELECT: &str = "SELECT task_id, status, expires_at, ttl_ms, outcome,
    strftime('%Y-%m-%dT%H:%M:%fZ', created_at / 1000.0, 'unixepoch'),
    strftime('%Y-%m-%dT%H:%M:%fZ', updated_at / 1000.0, 'unixepoch') FROM task";
const MISSING: &str = "Task not found";

struct RowData {
    id: String,
    phase: String,
    expires_at: Option<i64>,
    ttl: Option<i64>,
    outcome: Value,
    created: String,
    updated: String,
}

impl RowData {
    fn read(row: &Row<'_>) -> rusqlite::Result<Self> {
        let outcome: Option<String> = row.get(4)?;
        let outcome = outcome
            .map(|text| {
                serde_json::from_str(&text).map_err(|err| {
                    rusqlite::Error::FromSqlConversionFailure(
                        4,
                        rusqlite::types::Type::Text,
                        Box::new(err),
                    )
                })
            })
            .transpose()?
            .unwrap_or(Value::Null);
        Ok(Self {
            id: row.get(0)?,
            phase: row.get(1)?,
            expires_at: row.get(2)?,
            ttl: row.get(3)?,
            outcome,
            created: row.get(5)?,
            updated: row.get(6)?,
        })
    }

    fn view(&self) -> Value {
        let status = match self.phase.as_str() {
            "queued" | "dispatched" | "cancelling" => "working",
            other => other,
        };
        let mut out = json!({"taskId":self.id,"status":status,"createdAt":self.created,
            "lastUpdatedAt":self.updated,"ttl":self.ttl,"pollInterval":500});
        if let Some(message) = self.outcome["message"]
            .as_str()
            .filter(|_| status == "failed")
        {
            out["statusMessage"] = json!(message);
        }
        if status == "cancelled" {
            out["statusMessage"] = json!("Cancelled before dispatch.");
        }
        out
    }

    fn result(self) -> Option<Outcome> {
        match self.phase.as_str() {
            "completed" => Some(Ok(relate(self.outcome, &self.id))),
            "failed" => Some(Err(self.outcome)),
            "cancelled" => Some(Err(error(-32000, "Task was cancelled"))),
            _ => None,
        }
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn private_file(path: &Path) -> std::io::Result<File> {
    OpenOptions::new()
        .create(true)
        .truncate(false)
        .mode(0o600)
        .read(true)
        .write(true)
        .open(path)
}

fn storage_error(err: rusqlite::Error) -> Value {
    eprintln!("[bezbrowser] Task storage: {err}");
    error(-32603, "Task state unavailable")
}

impl Store {
    pub fn open(dir: &str) -> anyhow::Result<Self> {
        let dir = Path::new(dir);
        // Keep a separate lock and database from Node at this stage. Recovery
        // must never demote a running task in another process to 'failed'.
        let state_lock = private_file(&dir.join("rust-tasks.lock"))?;
        state_lock
            .try_lock()
            .map_err(|err| anyhow::anyhow!("Cannot lock Rust task state: {err:?}"))?;
        let path = dir.join("rust-tasks.sqlite");
        private_file(&path)?;
        let mut db = Connection::open(path)?;
        db.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
            CREATE TABLE IF NOT EXISTS task (
                task_id TEXT PRIMARY KEY, owner TEXT NOT NULL, status TEXT NOT NULL,
                created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER,
                ttl_ms INTEGER, outcome TEXT
            );
            CREATE INDEX IF NOT EXISTS task_owner_id ON task(owner, task_id);
            CREATE INDEX IF NOT EXISTS task_expiry ON task(expires_at);",
        )?;
        let recovery = db.transaction()?;
        let now = now_ms();
        for (phase, dispatched) in [
            ("queued", false),
            ("dispatched", true),
            ("cancelling", true),
        ] {
            recovery.execute(
                "UPDATE task SET status='failed', outcome=?, updated_at=? WHERE status=?",
                params![interrupted(dispatched).to_string(), now, phase],
            )?;
        }
        recovery.commit()?;
        let (changed, _) = watch::channel(false);
        Ok(Self {
            db: Mutex::new(db),
            changed,
            updates: broadcast::channel(256).0,
            failures: Mutex::new(BTreeMap::new()),
            _state_lock: state_lock,
        })
    }

    pub(crate) fn updates(&self) -> broadcast::Receiver<(String, String)> {
        self.updates.subscribe()
    }

    fn wake_task(&self, id: &str, owner: &str) {
        self.changed.send_modify(|_| {});
        let _ = self.updates.send((owner.to_owned(), id.to_owned()));
    }

    pub(crate) fn changes(&self) -> watch::Receiver<bool> {
        self.changed.subscribe()
    }

    pub fn close_waiters(&self) {
        self.changed.send_replace(true);
    }

    pub fn is_closing(&self) -> bool {
        *self.changed.borrow()
    }

    pub fn record_storage_failure(
        &self,
        id: &str,
        owner: &str,
        ttl: Option<u64>,
        dispatched: bool,
    ) {
        let now = now_ms();
        let failure = storage_interrupted(dispatched);
        // Prefer a durable terminal receipt when that transition is writable.
        // If even the failure cannot be stored, expose it in this process.
        let persisted = self.db.lock().unwrap().execute(
            "UPDATE task SET status='failed', outcome=?, updated_at=? WHERE task_id=? AND owner=? AND status IN ('queued','dispatched','cancelling')",
            params![failure.to_string(), now, id, owner],
        ).map_err(storage_error);
        if persisted.is_ok() {
            self.wake_task(id, owner);
            return;
        }
        let mut failures = self.failures.lock().unwrap();
        failures.retain(|_, (expires, _)| expires.is_none_or(|at| at > now));
        failures.insert(
            (id.to_owned(), owner.to_owned()),
            (ttl.map(|value| now.saturating_add(value as i64)), failure),
        );
        drop(failures);
        self.wake_task(id, owner);
    }

    fn with_storage_failure(&self, mut row: RowData, owner: &str) -> RowData {
        if matches!(row.phase.as_str(), "queued" | "dispatched" | "cancelling") {
            if let Some((_, failure)) = self
                .failures
                .lock()
                .unwrap()
                .get(&(row.id.clone(), owner.to_owned()))
            {
                row.phase = "failed".into();
                row.outcome = failure.clone();
            }
        }
        row
    }

    pub fn create(&self, id: &str, owner: &str, ttl: Option<u64>) -> Outcome {
        let now = now_ms();
        let db = self.db.lock().unwrap();
        db.execute(
            "DELETE FROM task WHERE expires_at IS NOT NULL AND expires_at<=? AND status IN ('completed','failed','cancelled')",
            [now],
        )
        .map_err(storage_error)?;
        db.execute(
            "INSERT INTO task(task_id, owner, status, created_at, updated_at, expires_at, ttl_ms)
            VALUES (?, ?, 'queued', ?, ?, ?, ?)",
            params![
                id,
                owner,
                now,
                now,
                ttl.map(|value| now + value as i64),
                ttl.map(|value| value as i64)
            ],
        )
        .map_err(storage_error)?;
        let row = db
            .query_row(
                &format!("{SELECT} WHERE task_id=? AND owner=?"),
                params![id, owner],
                RowData::read,
            )
            .map_err(storage_error)?;
        Ok(row.view())
    }

    pub fn dispatch(&self, id: &str, owner: &str) -> Result<bool, Value> {
        let now = now_ms();
        let db = self.db.lock().unwrap();
        // An expired queued task is never sent. A dispatched task may finish
        // after expiry; its outcome is still persisted until pruning.
        db.execute("UPDATE task SET status='failed', updated_at=?, outcome=? WHERE task_id=? AND owner=? AND status='queued' AND expires_at IS NOT NULL AND expires_at<=?",
            params![now, error(-32603, "Task expired before dispatch").to_string(), id, owner, now]).map_err(storage_error)?;
        db.execute("UPDATE task SET status='dispatched', updated_at=? WHERE task_id=? AND owner=? AND status='queued' AND (expires_at IS NULL OR expires_at>?)",
            params![now, id, owner, now]).map(|rows| rows == 1).map_err(storage_error)
    }

    pub fn finish(&self, id: &str, owner: &str, outcome: Outcome) -> Result<(), Value> {
        let (status, data) = match outcome {
            Ok(value) => ("completed", value),
            Err(err) => ("failed", err),
        };
        let result = self.db.lock().unwrap().execute(
            "UPDATE task SET status=?, outcome=?, updated_at=? WHERE task_id=? AND owner=? AND status IN ('dispatched','cancelling')",
            params![status, data.to_string(), now_ms(), id, owner],
        ).map_err(storage_error);
        self.wake_task(id, owner);
        result.map(|_| ())
    }

    fn read_active(db: &Connection, id: &str, owner: &str, now: i64) -> Result<RowData, Value> {
        db.query_row(
            &format!(
                "{SELECT} WHERE task_id=? AND owner=? AND (expires_at IS NULL OR expires_at>?)"
            ),
            params![id, owner, now],
            RowData::read,
        )
        .optional()
        .map_err(storage_error)?
        .ok_or_else(|| error(-32602, MISSING))
    }

    fn lookup(&self, id: &str, owner: &str, now: i64) -> Result<RowData, Value> {
        Self::read_active(&self.db.lock().unwrap(), id, owner, now)
            .map(|row| self.with_storage_failure(row, owner))
    }

    pub fn get_modern(&self, id: &str, owner: &str) -> Outcome {
        let row = self.lookup(id, owner, now_ms())?;
        Ok(modern_view(row.view(), &row.outcome, "complete"))
    }

    pub fn cancel(&self, id: &str, owner: &str) -> Result<(), Value> {
        let now = now_ms();
        let db = self.db.lock().unwrap();
        let row = self.with_storage_failure(Self::read_active(&db, id, owner, now)?, owner);
        if let Some(phase) = cancellation_phase(&row.phase) {
            db.execute(
                "UPDATE task SET status=?, updated_at=? WHERE task_id=? AND owner=?",
                params![phase, now, id, owner],
            )
            .map_err(storage_error)?;
            self.wake_task(id, owner);
        }
        // Dispatch has no rollback. Keep its observer alive and publish its
        // actual terminal receipt instead of dropping the bridge response.
        Ok(())
    }

    pub fn get(&self, id: &str, owner: &str) -> Outcome {
        Ok(self.lookup(id, owner, now_ms())?.view())
    }

    pub fn list(&self, owner: &str, after: &str) -> Outcome {
        let db = self.db.lock().unwrap();
        let mut query = db
            .prepare(&format!(
                "{SELECT} WHERE owner=? AND task_id>? AND (expires_at IS NULL OR expires_at>?) ORDER BY task_id LIMIT ?"
            ))
            .map_err(storage_error)?;
        let rows = query
            .query_map(
                params![owner, after, now_ms(), PAGE_SIZE + 1],
                RowData::read,
            )
            .map_err(storage_error)?;
        let tasks = rows
            .map(|row| row.map(|task| self.with_storage_failure(task, owner).view()))
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(storage_error)?;
        Ok(page(tasks))
    }

    pub async fn wait(&self, id: &str, owner: &str) -> Outcome {
        // Subscribe first so completion between the read and await is not lost.
        let mut changes = self.changed.subscribe();
        loop {
            let closing = *changes.borrow_and_update();
            let now = now_ms();
            let task = self.lookup(id, owner, now)?;
            let expires_at = task.expires_at;
            if let Some(outcome) = task.result() {
                return outcome;
            }
            if closing {
                return Err(error(-32603, "Server is shutting down"));
            }
            match expires_at {
                Some(expires_at) => {
                    let remaining = (expires_at - now) as u64;
                    let _ =
                        tokio::time::timeout(Duration::from_millis(remaining), changes.changed())
                            .await;
                }
                None => {
                    let _ = changes.changed().await;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn queued_and_dispatched_are_working_but_only_terminal_has_result() {
        for (phase, status, outcome) in [
            ("queued", "working", Value::Null),
            ("dispatched", "working", Value::Null),
            ("cancelling", "working", Value::Null),
            ("cancelled", "cancelled", Value::Null),
            ("completed", "completed", json!({"content":[]})),
            ("failed", "failed", error(-32603, "Unknown outcome")),
        ] {
            let row = RowData {
                id: "sample".into(),
                phase: phase.into(),
                expires_at: Some(0),
                ttl: Some(1000),
                outcome: outcome.clone(),
                created: "2026-12-31T00:00:00.000Z".into(),
                updated: "2026-12-31T00:00:00.001Z".into(),
            };
            let view = row.view();
            assert_eq!(view["status"], status);
            assert_eq!(view["ttl"], 1000);
            assert_eq!(
                view["statusMessage"],
                match phase {
                    "failed" => json!("Unknown outcome"),
                    "cancelled" => json!("Cancelled before dispatch."),
                    _ => Value::Null,
                }
            );
            assert_eq!(
                row.result(),
                match phase {
                    "completed" => Some(Ok(relate(outcome, "sample"))),
                    "failed" => Some(Err(outcome)),
                    "cancelled" => Some(Err(error(-32000, "Task was cancelled"))),
                    _ => None,
                }
            );
        }
    }
}
