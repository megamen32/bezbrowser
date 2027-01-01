use serde_json::{Value, json};
use std::collections::HashSet;

fn tab_name(schema: &Value) -> Option<&str> {
    let name = schema["name"].as_str()?;
    (name.starts_with("browser_")
        && name.len() <= 128
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        && schema["inputSchema"]["type"] == "object"
        && schema["inputSchema"]["required"]
            .as_array()
            .is_some_and(|required| required.iter().any(|key| key == "tabId")))
    .then_some(name)
}

pub fn for_peers(base: &Value, mut peers: Vec<Value>) -> (Value, Vec<Value>) {
    let mut catalog = base.clone();
    let tools = catalog["tools"]
        .as_array_mut()
        .expect("server tool catalog");
    let reserved: HashSet<_> = base["tools"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    for peer in &mut peers {
        let mut names = Vec::new();
        for schema in peer["tabTools"].as_array().into_iter().flatten() {
            if let Some(name) = tab_name(schema) {
                if reserved.contains(name) || names.iter().any(|known| known == name) {
                    continue;
                }
                // MCP has one schema per name. Different connected extension
                // versions may both execute their own version of that tool.
                if !tools.iter().any(|tool| tool["name"] == name) {
                    tools.push(schema.clone());
                }
                names.push(name.to_owned());
            }
        }
        peer["tabTools"] = json!(names);
    }
    (catalog, peers)
}

#[derive(Debug, PartialEq, Eq)]
pub enum Route {
    Control,
    Extension,
    NoTarget,
    NotOffered,
    Other,
}

impl Route {
    pub fn select(name: &str, browser_id: Option<&str>, peers: &[Value]) -> Self {
        if matches!(
            name,
            "browser_status" | "browser_tabs" | "browser_tab_claim" | "browser_tab_release"
        ) {
            return Self::Control;
        }
        let mut known = false;
        for peer in peers {
            if peer["tabTools"]
                .as_array()
                .is_some_and(|tools| tools.iter().any(|tool| tool == name))
            {
                if browser_id.is_some() && peer["browserId"].as_str() == browser_id {
                    return Self::Extension;
                }
                known = true;
            }
        }
        match (known, browser_id) {
            (false, _) => Self::Other,
            (true, None) => Self::NoTarget,
            (true, Some(_)) => Self::NotOffered,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_tab_scoped_names_are_accepted() {
        let valid =
            json!({"name":"browser_new","inputSchema":{"type":"object","required":["tabId"]}});
        for (declaration, expected) in [
            (valid.clone(), Some("browser_new")),
            (json!({"name":"browser_new"}), None),
            (
                json!({"name":"browser_bad-name","inputSchema":{"type":"object","required":["tabId"]}}),
                None,
            ),
            (
                json!({"name":"browser_new","inputSchema":{"type":"object","required":["browserId"]}}),
                None,
            ),
        ] {
            assert_eq!(tab_name(&declaration), expected);
        }
    }

    #[test]
    fn catalog_does_not_depend_on_the_extension_used_at_build_time() {
        let server = json!({"name":"browser_status"});
        let spoof =
            json!({"name":"browser_status","inputSchema":{"type":"object","required":["tabId"]}});
        let old =
            json!({"name":"browser_new","inputSchema":{"type":"object","required":["tabId"]}});
        let updated = json!({"name":"browser_new","inputSchema":{"type":"object","required":["tabId","flag"]}});
        let added =
            json!({"name":"browser_added","inputSchema":{"type":"object","required":["tabId"]}});
        let base = json!({"tools":[server]});
        let older = json!({"browserId":"old","tabTools":[old,spoof,old]});
        let newer = json!({"browserId":"new","tabTools":[updated,added]});
        for (input, expected_tools, expected_names) in [
            (vec![], json!([server]), vec![]),
            (
                vec![
                    older.clone(),
                    newer.clone(),
                    json!({"browserId":"offline-tools"}),
                ],
                json!([server, old, added]),
                vec![
                    json!(["browser_new"]),
                    json!(["browser_new", "browser_added"]),
                    json!([]),
                ],
            ),
            (
                vec![newer],
                json!([server, updated, added]),
                vec![json!(["browser_new", "browser_added"])],
            ),
        ] {
            let (catalog, peers) = for_peers(&base, input);
            assert_eq!(catalog["tools"], expected_tools);
            assert_eq!(
                peers
                    .into_iter()
                    .map(|peer| peer["tabTools"].clone())
                    .collect::<Vec<_>>(),
                expected_names
            );
        }
    }

    #[test]
    fn routes_only_to_the_selected_extensions_declaration() {
        let peers = vec![
            json!({"browserId":"old","tabTools":["browser_common"]}),
            json!({"browserId":"new","tabTools":["browser_common","browser_added"]}),
        ];
        for (name, target, route) in [
            ("browser_status", None, Route::Control),
            ("browser_common", Some("old"), Route::Extension),
            ("browser_common", Some("new"), Route::Extension),
            ("browser_added", Some("new"), Route::Extension),
            ("browser_added", Some("old"), Route::NotOffered),
            ("browser_added", None, Route::NoTarget),
            ("browser_absent", Some("new"), Route::Other),
        ] {
            assert_eq!(Route::select(name, target, &peers), route);
        }
    }
}
