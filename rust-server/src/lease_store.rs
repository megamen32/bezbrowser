use crate::tabs::Lease;
use anyhow::{Result, ensure};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde_json::{Value, json};
use std::{
    fs::OpenOptions,
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::Path,
    sync::Mutex,
};

pub struct Store(Mutex<Connection>);

impl Store {
    pub fn open(dir: &Path) -> Result<Self> {
        let path = dir.join("rust-leases.sqlite");
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(&path)?;
        ensure!(
            file.metadata()?.permissions().mode() & 0o077 == 0,
            "lease database must be private"
        );
        let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        db.execute_batch(
            "PRAGMA synchronous = FULL;
             CREATE TABLE IF NOT EXISTS leases(
                 browser TEXT NOT NULL, tab TEXT NOT NULL, record TEXT NOT NULL,
                 PRIMARY KEY(browser, tab)
             );",
        )?;
        Ok(Self(Mutex::new(db)))
    }

    pub fn all(&self) -> Result<Vec<Lease>, Value> {
        let db = self.0.lock().unwrap();
        let mut query = db.prepare("SELECT record FROM leases").map_err(storage)?;
        let rows = query
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(storage)?;
        rows.map(|row| serde_json::from_str(&row.map_err(storage)?).map_err(storage))
            .collect()
    }

    /// The caller plans the mutation with no effects. Commit before anything
    /// bearing the new fence can reach the browser or the MCP caller.
    pub fn update<T>(
        &self,
        browser: &str,
        tab: u64,
        plan: impl FnOnce(Option<&Lease>) -> Result<(Lease, T), Value>,
    ) -> Result<T, Value> {
        self.update_then(browser, tab, plan, Ok)
    }

    /// Keep a synchronous publication ordered with other changes to the store.
    /// If publication fails, the committed fence is still never reused.
    pub fn update_then<T, U>(
        &self,
        browser: &str,
        tab: u64,
        plan: impl FnOnce(Option<&Lease>) -> Result<(Lease, T), Value>,
        publish: impl FnOnce(T) -> Result<U, Value>,
    ) -> Result<U, Value> {
        let mut db = self.0.lock().unwrap();
        let tx = db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(storage)?;
        let tab = tab.to_string();
        let record: Option<String> = tx
            .query_row(
                "SELECT record FROM leases WHERE browser=? AND tab=?",
                params![browser, tab],
                |row| row.get(0),
            )
            .optional()
            .map_err(storage)?;
        let old = record
            .as_deref()
            .map(serde_json::from_str)
            .transpose()
            .map_err(storage)?;
        let (next, output) = plan(old.as_ref())?;
        if old.as_ref() != Some(&next) {
            tx.execute(
                "INSERT INTO leases(browser,tab,record) VALUES(?,?,?)
                 ON CONFLICT(browser,tab) DO UPDATE SET record=excluded.record",
                params![browser, tab, serde_json::to_string(&next).map_err(storage)?],
            )
            .map_err(storage)?;
        }
        tx.commit().map_err(storage)?;
        publish(output)
    }
}

fn storage(_: impl std::error::Error) -> Value {
    json!({"code":"STORAGE_ERROR","message":"Could not access tab lease state"})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn public_storage_error_does_not_disclose_internal_details() {
        for message in ["private path", "private SQL"] {
            let public = storage(std::io::Error::other(message));
            assert_eq!(public["code"], "STORAGE_ERROR");
            assert!(!public.to_string().contains(message));
        }
    }
}
