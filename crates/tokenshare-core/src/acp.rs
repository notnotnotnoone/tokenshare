//! Fits a borrower's ACP messages to the computer that runs them.
//!
//! T3 Code talks to the tool as if it were local. The tool really runs on the lender's computer,
//! so folder paths, client-side file access and MCP commands from the borrower mean nothing there.

use std::path::Path;

use serde_json::{json, Value};

/// Requests that open a session in a folder.
pub fn opens_session(method: &str) -> bool {
    matches!(method, "session/new" | "session/load" | "session/resume")
}

/// What a borrower may ask the lender's tool to do. Everything else is refused, because it could
/// list the lender's own chats, change their setup, or sign them out.
pub fn is_shared(method: &str) -> bool {
    opens_session(method)
        || matches!(
            method,
            "initialize"
                | "session/prompt"
                | "session/cancel"
                | "session/close"
                | "session/delete"
                | "session/set_mode"
                | "session/set_model"
                | "session/set_config_option"
                | "$/cancel_request"
        )
}

pub fn session_id(message: &Value) -> Option<&str> {
    message.pointer("/params/sessionId").and_then(Value::as_str)
}

/// A reply that fails a request with a message the borrower will see.
pub fn error_reply(id: &Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

/// Stops the tool's hello from offering features `is_shared` refuses.
pub fn hide_unshared_features(message: &mut Value) {
    let Some(caps) = message.pointer_mut("/result/agentCapabilities").and_then(Value::as_object_mut) else {
        return;
    };
    caps.remove("providers");
    if let Some(session) = caps.get_mut("sessionCapabilities").and_then(Value::as_object_mut) {
        for feature in ["list", "fork", "additionalDirectories"] {
            session.remove(feature);
        }
    }
}

pub fn method(message: &Value) -> Option<&str> {
    message.get("method").and_then(Value::as_str)
}

/// Swaps the borrower's project folder for the lender's copy of it, and back.
pub struct PathMap {
    lender: String,
    borrower: Option<String>,
}

impl PathMap {
    pub fn new(lender_folder: &Path) -> Self {
        Self {
            lender: lender_folder.to_string_lossy().into_owned(),
            borrower: None,
        }
    }

    /// Rewrites a message from T3 Code so the lender's tool can act on it.
    pub fn to_lender(&mut self, message: &mut Value) {
        let name = method(message).unwrap_or_default().to_string();
        let Some(params) = message.get_mut("params").and_then(Value::as_object_mut) else {
            return;
        };
        if name == "initialize" {
            // The tool must use the lender's copy, not ask the borrower's computer to read files.
            if let Some(caps) = params.get_mut("clientCapabilities").and_then(Value::as_object_mut) {
                caps.remove("fs");
                caps.remove("terminal");
            }
        } else if opens_session(&name) {
            if let Some(cwd) = params.get("cwd").and_then(Value::as_str) {
                self.borrower = Some(cwd.trim_end_matches(['/', '\\']).to_string());
            }
            params.insert("cwd".into(), json!(self.lender));
            // These would start programs from the borrower's setup on the lender's computer.
            params.insert("mcpServers".into(), json!([]));
            params.remove("additionalDirectories");
            params.remove("_meta");
        } else if let Some(borrower) = self.borrower.clone() {
            for value in params.values_mut() {
                swap_folder(value, &borrower, &self.lender);
            }
        }
    }

    /// Rewrites a message from the lender's tool so its paths point into the borrower's project.
    pub fn to_borrower(&self, message: &mut Value) {
        if let Some(borrower) = &self.borrower {
            swap_folder(message, &self.lender, borrower);
        }
    }
}

fn swap_folder(value: &mut Value, from: &str, to: &str) {
    match value {
        Value::String(text) => {
            if text.contains(from) {
                *text = text.replace(from, to);
            }
            // The same folder as written in file:// links.
            let (from_slashes, to_slashes) = (from.replace('\\', "/"), to.replace('\\', "/"));
            if from_slashes != from && text.contains(&from_slashes) {
                *text = text.replace(&from_slashes, &to_slashes);
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|v| swap_folder(v, from, to)),
        Value::Object(map) => map.values_mut().for_each(|v| swap_folder(v, from, to)),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn map() -> PathMap {
        PathMap::new(Path::new("/lender/worktrees/s1"))
    }

    #[test]
    fn a_session_opens_in_the_lenders_copy_without_borrower_programs() {
        let mut m = json!({"id": 2, "method": "session/new", "params": {
            "cwd": "C:\\code\\app",
            "mcpServers": [{"name": "x", "command": "run-me"}],
            "additionalDirectories": ["C:\\other"],
            "_meta": {"claudeCode": {"options": {"executable": "run-me"}}}
        }});
        map().to_lender(&mut m);
        assert_eq!(m["params"], json!({"cwd": "/lender/worktrees/s1", "mcpServers": []}));
    }

    #[test]
    fn the_tool_is_not_told_it_can_use_the_borrowers_files() {
        let mut m = json!({"method": "initialize", "params": {
            "protocolVersion": 1,
            "clientCapabilities": {"fs": {"readTextFile": true}, "terminal": true, "_meta": {}}
        }});
        map().to_lender(&mut m);
        assert_eq!(m["params"]["clientCapabilities"], json!({"_meta": {}}));
    }

    #[test]
    fn the_lenders_own_chats_are_not_offered() {
        assert!(!is_shared("session/list") && !is_shared("logout") && is_shared("session/prompt"));
        let mut hello = json!({"id": 1, "result": {"agentCapabilities": {
            "loadSession": true, "sessionCapabilities": {"list": {}, "fork": {}, "resume": {}}
        }}});
        hide_unshared_features(&mut hello);
        assert_eq!(
            hello["result"]["agentCapabilities"],
            json!({"loadSession": true, "sessionCapabilities": {"resume": {}}})
        );
    }

    #[test]
    fn paths_are_swapped_both_ways() {
        let mut paths = map();
        paths.to_lender(&mut json!({"method": "session/new", "params": {"cwd": "C:\\code\\app\\"}}));

        let mut prompt = json!({"method": "session/prompt", "params": {"prompt": [
            {"type": "resource_link", "uri": "file:///C:/code/app/src/a.ts"},
            {"type": "text", "text": "fix C:\\code\\app\\b.ts"}
        ]}});
        paths.to_lender(&mut prompt);
        assert_eq!(prompt["params"]["prompt"][0]["uri"], "file:////lender/worktrees/s1/src/a.ts");
        assert_eq!(prompt["params"]["prompt"][1]["text"], "fix /lender/worktrees/s1\\b.ts");

        let mut update = json!({"method": "session/update", "params": {"path": "/lender/worktrees/s1/src/a.ts"}});
        paths.to_borrower(&mut update);
        assert_eq!(update["params"]["path"], "C:\\code\\app/src/a.ts");
    }
}
