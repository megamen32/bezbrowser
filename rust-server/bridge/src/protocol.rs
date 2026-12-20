use ring::hmac;
use serde_json::{Value, json};

pub type Outcome = Result<Value, Value>;

pub fn resolve(peers: &[&Value], request: &Value) -> Result<usize, Value> {
    match request.get("browserId") {
        None|Some(Value::Null)=>match peers.len(){
            0=>Err(json!({"code":"BROWSER_OFFLINE","message":"No bezbrowser extension is connected.","details":{"browsers":[]}})),
            1=>Ok(0),
            _=>Err(json!({"code":"BROWSER_REQUIRED","message":"Choose an explicit browserId from browser_status.","details":{"browsers":peers}}))
        },
        Some(id)=>peers.iter().position(|p|&p["browserId"]==id).ok_or_else(||json!({"code":"BROWSER_OFFLINE","message":"The requested browser is not connected.","details":{"browserId":id}}))
    }
}

pub fn command_frame(
    request: &Value,
    epoch: &str,
    id: &str,
    now: u64,
) -> Result<(Value, u64), Value> {
    if request["operation"].as_str().is_none_or(str::is_empty) {
        return Err(
            json!({"code":"INVALID_ARGUMENT","message":"Operation required.","details":{}}),
        );
    }
    let duration = request["timeoutMs"].as_u64().unwrap_or(60000).min(300000);
    let mut frame = json!({"type":"command","epoch":epoch,"id":id,"operation":request["operation"],"args":request.get("args").cloned().unwrap_or_else(||json!({})),"deadline":now+duration});
    for field in ["lease", "sessionGroup"] {
        if !request[field].is_null() {
            frame[field] = request[field].clone();
        }
    }
    Ok((frame, duration))
}

pub fn signature(key: &hmac::Key, text: &str) -> String {
    hmac::sign(key, text.as_bytes())
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub fn authenticate(
    key: &hmac::Key,
    nonce: &str,
    m: &Value,
    epoch: &str,
    now: u64,
) -> Option<(Value, Value)> {
    let browser = m["browserId"].as_str()?;
    let boot = m["bootId"].as_str()?;
    if m["type"] != "hello"
        || m["protocol"] != 1
        || [browser, boot].iter().any(|s| {
            !(1..=128).contains(&s.len())
                || !s
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        })
    {
        return None;
    }
    let proof = m["proof"].as_str()?;
    if proof.len() != 64 || !proof.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let mut tag = [0; 32];
    for (i, byte) in tag.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&proof[i * 2..i * 2 + 2], 16).ok()?;
    }
    let challenge = format!("{nonce}:{browser}:{boot}");
    hmac::verify(key, format!("bezbrowser:v1:{challenge}").as_bytes(), &tag).ok()?;
    let mut info = json!({"browserId":browser,"bootId":boot,"epoch":epoch,"connectedAt":now,"lastSeen":now,"status":"connected",
        "browserLabel":m["browserLabel"].as_str().unwrap_or_default().chars().take(256).collect::<String>(),
        "extensionVersion":m["extensionVersion"].as_str().unwrap_or_default(),
        "userScripts":if m["userScripts"]=="available" {"available"}else{"disabled"}});
    if let Some(version) = m["runtimeCodeVersion"].as_str() {
        info["runtimeCodeVersion"] = json!(version.chars().take(64).collect::<String>());
    }
    if m["routeLabelsVersion"] == 1 {
        info["routeLabelsVersion"] = json!(1);
    }
    if let Some(tools) = m.get("tabTools") {
        if tools.as_array()?.len() > 256 || tools.to_string().len() > 1024 * 1024 {
            return None;
        }
        info["tabTools"] = tools.clone();
    }
    let proof = signature(key, &format!("bezbrowser:v1:welcome:{challenge}:{epoch}"));
    Some((
        info,
        json!({"type":"welcome","protocol":1,"epoch":epoch,"proof":proof}),
    ))
}

#[derive(Debug, PartialEq)]
pub enum Action {
    Ignore,
    Reply(Value),
    Finish(String, Outcome),
    Reject(&'static str),
}

pub fn incoming(mut m: Value, epoch: &str) -> Action {
    match m["type"].as_str() {
        None | Some("") => Action::Reject("invalid_message"),
        Some("ping") => {
            let mut reply = json!({"type":"pong"});
            if let Some(id) = m.get("id") {
                reply["id"] = id.clone();
            }
            Action::Reply(reply)
        }
        Some("pong") => Action::Ignore,
        _ if m["epoch"] != epoch => Action::Ignore,
        Some("event") if m["event"].as_str().is_some_and(|s| !s.is_empty()) => Action::Ignore,
        Some("event") => Action::Reject("invalid_event"),
        Some("result") => {
            let Some(id) = m["id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
            else {
                return Action::Reject("invalid_result");
            };
            match (m.get("result"), m.get("error")) {
                (Some(_), None) => Action::Finish(id, Ok(m["result"].take())),
                (None, Some(e)) if e["code"].is_string() && e["message"].is_string() => {
                    let mut details = match e.get("details") {
                        None => json!({}),
                        Some(v) if v.is_object() => v.clone(),
                        Some(v) => json!({"details":v}),
                    };
                    details["commandId"] = json!(id);
                    let code = if e["code"] == "" {
                        "EXECUTOR_ERROR".into()
                    } else {
                        e["code"].clone()
                    };
                    let message = if e["message"] == "" {
                        "Browser operation failed.".into()
                    } else {
                        e["message"].clone()
                    };
                    Action::Finish(
                        id,
                        Err(json!({"code":code,"message":message,"details":details})),
                    )
                }
                _ => Action::Reject("invalid_result"),
            }
        }
        _ => Action::Reject("invalid_message_type"),
    }
}
