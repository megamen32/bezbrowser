use bezbrowser_bridge::Bridge;
use ring::digest::{SHA256, digest};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::{fs, os::unix::fs::DirBuilderExt, path::Path, sync::Mutex};

type Outcome = Result<Value, Value>;
pub struct Store(Mutex<Connection>);

fn fingerprint(name: &Value, args: &Value) -> Vec<u8> {
    let mut fields = args.clone();
    if let Some(map) = fields.as_object_mut() {
        for key in ["leaseId", "timeoutMs", "requestId"] {
            map.remove(key);
        }
    }
    fields.sort_all_objects();
    digest(&SHA256, json!([name, fields]).to_string().as_bytes())
        .as_ref()
        .to_vec()
}

fn previous(matches: bool, stored: Option<String>) -> Outcome {
    if !matches {
        return Err(
            json!({"code":"IDEMPOTENCY_CONFLICT","message":"Request ID reused with different arguments"}),
        );
    }
    stored.and_then(|s|serde_json::from_str(&s).ok()).unwrap_or_else(||Err(json!({"code":"OUTCOME_UNKNOWN","message":"Request already started; inspect the tab before trying again"})))
}

impl Store {
    pub fn open(dir: &str) -> anyhow::Result<Self> {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)?;
        let db = Connection::open(Path::new(dir).join("rust-receipts.sqlite"))?;
        db.execute_batch("CREATE TABLE IF NOT EXISTS receipts(client TEXT, id TEXT, fingerprint BLOB NOT NULL, outcome TEXT, PRIMARY KEY(client,id))")?;
        Ok(Self(Mutex::new(db)))
    }
    fn reserve(&self, client: &str, id: &str, hash: &[u8]) -> rusqlite::Result<Option<Outcome>> {
        let db = self.0.lock().unwrap();
        if db.execute(
            "INSERT INTO receipts(client,id,fingerprint) VALUES(?,?,?) ON CONFLICT DO NOTHING",
            params![client, id, hash],
        )? == 1
        {
            return Ok(None);
        }
        db.query_row(
            "SELECT fingerprint=?,outcome FROM receipts WHERE client=? AND id=?",
            params![hash, client, id],
            |row| Ok(Some(previous(row.get(0)?, row.get(1)?))),
        )
    }
    pub async fn run(&self, bridge: &Bridge, client: &str, command: Value) -> Outcome {
        let args = &command["args"]["arguments"];
        self.dispatch(bridge, client, &command["args"]["name"], args, &command)
            .await
    }
    pub async fn dispatch(
        &self,
        bridge: &Bridge,
        client: &str,
        name: &Value,
        args: &Value,
        command: &Value,
    ) -> Outcome {
        let Some(id) = args.get("requestId") else {
            return bridge.command(command.clone()).await;
        };
        let id = id
            .as_str()
            .filter(|s| !s.trim().is_empty() && s.len() <= 512)
            .ok_or_else(|| json!({"code":"INVALID_ARGUMENT","message":"Invalid requestId"}))?
            .to_owned();
        let hash = fingerprint(name, args);
        if let Some(result) = self
            .reserve(client, &id, &hash)
            .map_err(|_| json!({"code":"STORAGE_ERROR","message":"Request not dispatched"}))?
        {
            return result;
        }
        let result = bridge.command(command.clone()).await;
        let encoded = serde_json::to_string(&result).unwrap();
        self.0
            .lock()
            .unwrap()
            .execute(
                "UPDATE receipts SET outcome=? WHERE client=? AND id=?",
                params![encoded, client, id],
            )
            .map_err(
                |_| json!({"code":"OUTCOME_UNKNOWN","message":"Could not save browser result"}),
            )?;
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn retry_rules() {
        let name = json!("send");
        let a = fingerprint(&name, &json!({"text":"x","tabId":1}));
        assert_eq!(
            a,
            fingerprint(&name, &json!({"tabId":1,"leaseId":"old","text":"x"}))
        );
        assert_ne!(a, fingerprint(&name, &json!({"tabId":2,"text":"x"})));
        assert_eq!(previous(true, None).unwrap_err()["code"], "OUTCOME_UNKNOWN");
        assert_eq!(
            previous(false, None).unwrap_err()["code"],
            "IDEMPOTENCY_CONFLICT"
        );
        assert_eq!(previous(true, Some(r#"{"Ok":42}"#.into())), Ok(json!(42)));
    }
}
