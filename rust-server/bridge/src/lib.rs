mod protocol;
use axum::{
    Router,
    extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
    routing::get,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use protocol::*;
use ring::{
    hmac,
    rand::{SecureRandom, SystemRandom},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    sync::{mpsc, oneshot, watch},
    time::{Instant, sleep_until, timeout},
};
use uuid::Uuid;

struct Peer {
    info: Value,
    tx: mpsc::Sender<Value>,
    pending: HashMap<String, oneshot::Sender<Outcome>>,
}

#[derive(Clone)]
pub struct Bridge {
    connections: watch::Sender<()>,
    key: hmac::Key,
    peers: Arc<Mutex<Vec<Peer>>>,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

// Dropping the caller's future must also retire its pending response.
struct Pending<'a>(&'a Bridge, String, String);
impl Drop for Pending<'_> {
    fn drop(&mut self) {
        let Self(bridge, epoch, id) = self;
        if let Some(peer) = bridge
            .peers
            .lock()
            .unwrap()
            .iter_mut()
            .find(|p| p.info["epoch"] == epoch.as_str())
            && peer.pending.remove(id).is_some()
        {
            let _ = peer
                .tx
                .try_send(json!({"type":"cancel","epoch":epoch,"id":id}));
        }
    }
}

impl Bridge {
    pub fn new(device_key: String) -> Self {
        assert!(
            device_key.encode_utf16().count() >= 32,
            "device key must have at least 32 characters"
        );
        Self {
            key: hmac::Key::new(hmac::HMAC_SHA256, device_key.as_bytes()),
            peers: Default::default(),
            connections: watch::Sender::new(()),
        }
    }
    pub fn router(self) -> Router {
        Router::new().route(
            "/bridge",
            get(move |ws: WebSocketUpgrade| async move {
                ws.max_frame_size(64 * 1024 * 1024)
                    .on_upgrade(move |socket| self.accept(socket))
            }),
        )
    }
    /// A coalesced wake-up; consumers read the current authenticated peer set.
    pub fn connections(&self) -> watch::Receiver<()> {
        self.connections.subscribe()
    }

    pub async fn list(&self) -> Vec<Value> {
        self.peers
            .lock()
            .unwrap()
            .iter()
            .map(|p| p.info.clone())
            .collect()
    }

    pub fn set_lease(&self, browser: &str, epoch: &str, lease: Value) -> Result<(), Value> {
        let peers = self.peers.lock().unwrap();
        let peer = peers
            .iter()
            .find(|p| p.info["browserId"] == browser && p.info["epoch"] == epoch)
            .ok_or_else(
                || json!({"code":"BROWSER_RECONNECTED","message":"Browser connection changed"}),
            )?;
        peer.tx
            .try_send(json!({"type":"lease","epoch":epoch,"lease":lease}))
            .map_err(|_| json!({"code":"BROWSER_BUSY","message":"Lease queue full"}))
    }
    /// Trusted server API: `{operation, browserId?, args?, lease?, sessionGroup?, timeoutMs?}`.
    /// Omit browserId only for a single peer. Default timeout 60s, maximum 5min.
    /// Returns the raw result or `{code,message,details}`. OUTCOME_UNKNOWN is not retry-safe.
    pub async fn command(&self, request: Value) -> Result<Value, Value> {
        let id = Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        let (guard, ms) = {
            let mut peers = self.peers.lock().unwrap();
            let index = resolve(&peers.iter().map(|p| &p.info).collect::<Vec<_>>(), &request)?;
            let peer = &mut peers[index];
            let epoch = peer.info["epoch"].as_str().unwrap();
            if request.get("expectedEpoch").is_some_and(|e| e != epoch) {
                return Err(
                    json!({"code":"BROWSER_RECONNECTED","message":"Browser connection changed"}),
                );
            }
            let (frame, ms) = command_frame(&request, epoch, &id, now())?;
            if peer.pending.len() >= 256 || peer.tx.try_send(frame).is_err() {
                return Err(
                    json!({"code":"BROWSER_BUSY","message":"Browser command queue full.","details":{"dispatched":false}}),
                );
            }
            peer.pending.insert(id.clone(), tx);
            (Pending(self, epoch.into(), id.clone()), ms)
        };
        let result = timeout(Duration::from_millis(ms), rx).await;
        drop(guard);
        match result {
            Ok(Ok(outcome)) => outcome,
            _ => Err(
                json!({"code":"OUTCOME_UNKNOWN","message":"Browser disconnected or deadline elapsed.","details":{"commandId":id,"outcomeUnknown":true}}),
            ),
        }
    }

    async fn accept(self, mut socket: WebSocket) {
        let epoch = Uuid::new_v4().to_string();
        let mut bytes = [0; 32];
        if SystemRandom::new().fill(&mut bytes).is_err() {
            return;
        }
        let nonce = URL_SAFE_NO_PAD.encode(bytes);
        if !send(
            &mut socket,
            json!({"type":"challenge","protocol":1,"nonce":nonce}),
        )
        .await
        {
            return;
        }
        let hello = match timeout(Duration::from_secs(10), read(&mut socket)).await {
            Ok(Ok(m)) => m,
            Ok(Err(reason)) => return close(&mut socket, reason).await,
            Err(_) => return close(&mut socket, "authentication_timeout").await,
        };
        let Some((info, welcome)) = authenticate(&self.key, &nonce, &hello, &epoch, now()) else {
            return close(&mut socket, "authentication_failed").await;
        };
        let browser = info["browserId"].as_str().unwrap().to_owned();
        let boot = info["bootId"].as_str().unwrap().to_owned();
        let (tx, mut rx) = mpsc::channel(256);
        {
            let mut peers = self.peers.lock().unwrap();
            peers.retain(|p| p.info["browserId"] != info["browserId"]);
            peers.push(Peer {
                info,
                tx,
                pending: HashMap::new(),
            });
        }
        self.connections.send_replace(());
        let reason = if send(&mut socket, welcome).await {
            eprintln!(
                "[bezbrowser] bridge connected browserId={browser} bootId={boot} epoch={epoch}"
            );
            self.run(&mut socket, &epoch, &mut rx).await
        } else {
            "disconnected"
        };
        self.peers
            .lock()
            .unwrap()
            .retain(|p| p.info["epoch"] != epoch);
        self.connections.send_replace(());
        eprintln!(
            "[bezbrowser] bridge disconnected browserId={browser} bootId={boot} epoch={epoch} reason={reason}"
        );
        close(&mut socket, reason).await;
    }

    async fn run(
        &self,
        socket: &mut WebSocket,
        epoch: &str,
        rx: &mut mpsc::Receiver<Value>,
    ) -> &'static str {
        let mut last = Instant::now();
        let mut heartbeat = tokio::time::interval(Duration::from_secs(20));
        heartbeat.tick().await;
        loop {
            let frame = tokio::select! {
                msg = read(socket) => {
                    let m = match msg { Ok(m) => m, Err(reason) => return reason };
                    last = Instant::now();
                    let action = incoming(m, epoch);
                    let mut peers = self.peers.lock().unwrap();
                    let Some(peer) = peers.iter_mut().find(|p| p.info["epoch"] == epoch) else {
                        return "superseded";
                    };
                    peer.info["lastSeen"] = json!(now());
                    match action {
                        Action::Ignore => continue,
                        Action::Reject(reason) => return reason,
                        Action::Reply(m) => m,
                        Action::Finish(id, outcome) => {
                            if let Some(tx) = peer.pending.remove(&id) {
                                let _ = tx.send(outcome);
                            }
                            continue;
                        }
                    }
                },
                frame = rx.recv() => {
                    let Some(m) = frame else { return "superseded" };
                    if rx.is_closed() { return "superseded"; }
                    if m["type"] == "command" {
                        let id = m["id"].as_str().unwrap();
                        let deadline = m["deadline"].as_u64().unwrap();
                        let pending = || self.peers.lock().unwrap().iter().any(|p| {
                            p.info["epoch"] == epoch && p.pending.contains_key(id)
                        });
                        if deadline <= now() || !pending() { continue; }
                        if let Some(lease) = m.get("lease") {
                            let update = json!({"type":"lease","epoch":epoch,"lease":lease});
                            if !send(socket, update).await { return "disconnected"; }
                            if deadline <= now() || !pending() { continue; }
                        }
                    }
                    m
                },
                _ = sleep_until(last + Duration::from_secs(55)) => return "heartbeat_timeout",
                _ = heartbeat.tick() => json!({"type":"ping","id":Uuid::new_v4().to_string()}),
            };
            if !send(socket, frame).await {
                return "disconnected";
            }
        }
    }
}

async fn send(socket: &mut WebSocket, m: Value) -> bool {
    matches!(
        timeout(
            Duration::from_secs(5),
            socket.send(Message::Text(m.to_string().into()))
        )
        .await,
        Ok(Ok(()))
    )
}
async fn read(socket: &mut WebSocket) -> Result<Value, &'static str> {
    loop {
        let raw = match socket.recv().await {
            Some(Ok(m @ (Message::Text(_) | Message::Binary(_)))) => m.into_data(),
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
            _ => return Err("disconnected"),
        };
        let m: Value = serde_json::from_slice(&raw).map_err(|_| "invalid_json")?;
        if m["type"].as_str().is_none_or(str::is_empty) {
            return Err("invalid_message");
        }
        return Ok(m);
    }
}
async fn close(socket: &mut WebSocket, reason: &'static str) {
    let code = match reason {
        "disconnected" | "heartbeat_timeout" => return,
        "superseded" => 1012,
        "invalid_json" => 1007,
        _ => 1008,
    };
    let _ = timeout(
        Duration::from_secs(1),
        socket.send(Message::Close(Some(CloseFrame {
            code,
            reason: reason.into(),
        }))),
    )
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn routing_and_deadlines() {
        let a = json!({"browserId":"a"});
        let b = json!({"browserId":"b"});
        for (peers, request, expected) in [
            (vec![], json!({}), Err("BROWSER_OFFLINE")),
            (vec![&a], json!({}), Ok(0)),
            (vec![&a, &b], json!({}), Err("BROWSER_REQUIRED")),
            (vec![&a, &b], b.clone(), Ok(1)),
            (vec![&a], b.clone(), Err("BROWSER_OFFLINE")),
        ] {
            assert_eq!(
                resolve(&peers, &request).map_err(|e| e["code"].as_str().unwrap().to_owned()),
                expected.map_err(str::to_owned)
            );
        }
        for (ms, expected) in [(1, 1), (60000, 60000), (u64::MAX, 300000)] {
            let (frame, duration) = command_frame(
                &json!({"operation":"tabs","timeoutMs":ms,"lease":{"x":1},"sessionGroup":"g"}),
                "e",
                "i",
                10,
            )
            .unwrap();
            assert_eq!(duration, expected);
            assert_eq!(frame["deadline"], 10 + expected);
            assert_eq!(frame["lease"]["x"], 1);
            assert_eq!(frame["sessionGroup"], "g");
        }
    }
    #[test]
    fn hello_contract() {
        let key = hmac::Key::new(hmac::HMAC_SHA256, b"test");
        for (id, valid) in [
            ("a.B-_1", true),
            ("", false),
            ("a:b", false),
            ("я", false),
            (&"a".repeat(129), false),
        ] {
            let proof = signature(&key, &format!("bezbrowser:v1:n:{id}:b"));
            let hello = json!({"type":"hello","protocol":1,"browserId":id,"bootId":"b","proof":proof,"runtimeCodeVersion":"r"});
            let result = authenticate(&key, "n", &hello, "e", 5);
            assert_eq!(result.is_some(), valid);
            if let Some((info, _)) = result {
                assert_eq!(info["runtimeCodeVersion"], "r");
                assert_eq!(info["userScripts"], "disabled");
            }
            assert!(authenticate(&key, "other", &hello, "e", 5).is_none());
        }
    }
    #[test]
    fn inbound_frames() {
        for (frame, expected) in [
            (json!({"type":"result","epoch":"old"}), Action::Ignore),
            (
                json!({"type":"event","epoch":"e"}),
                Action::Reject("invalid_event"),
            ),
            (
                json!({"type":"event","epoch":"e","event":"tabs"}),
                Action::Ignore,
            ),
            (
                json!({"type":"ping"}),
                Action::Reply(json!({"type":"pong"})),
            ),
            (
                json!({"type":"result","epoch":"e","id":"i","result":null}),
                Action::Finish("i".into(), Ok(Value::Null)),
            ),
            (
                json!({"type":"result","epoch":"e","id":"i","result":null,"error":{}}),
                Action::Reject("invalid_result"),
            ),
            (
                json!({"type":"result","epoch":"e","id":"i","error":{"code":"x","message":"y"}}),
                Action::Finish(
                    "i".into(),
                    Err(json!({"code":"x","message":"y","details":{"commandId":"i"}})),
                ),
            ),
        ] {
            assert_eq!(incoming(frame, "e"), expected);
        }
    }
}
