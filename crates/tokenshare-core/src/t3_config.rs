use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use anyhow::{Context, Result};
use serde_json::{json, Map, Value};

use crate::grant::sanitize_t3_id;

/// Returns the default T3 Code v2 `settings.json` path (`~/.t3/userdata/settings.json`).
pub fn default_t3_settings_path() -> Option<PathBuf> {
    if let Ok(home) = std::env::var("T3CODE_HOME") {
        return Some(PathBuf::from(home).join("userdata").join("settings.json"));
    }
    dirs::home_dir().map(|h| h.join(".t3").join("userdata").join("settings.json"))
}

/// Whether T3 Code has been opened on this computer.
pub fn t3_is_set_up() -> bool {
    default_t3_settings_path()
        .and_then(|p| p.parent().map(Path::exists))
        .unwrap_or(false)
}

/// Several codes and squads can be added at once, and each edit rewrites the whole file.
fn one_at_a_time() -> MutexGuard<'static, ()> {
    static EDITING: Mutex<()> = Mutex::new(());
    EDITING.lock().unwrap_or_else(|e| e.into_inner())
}

/// Reads T3 Code's settings, lets `change` edit them, and saves them atomically if it did.
/// Preserves everything else and writes a `.tokenshare.bak` backup before modifying.
fn edit_t3(
    settings_path: &Path,
    change: impl FnOnce(&mut Map<String, Value>) -> Result<()>,
) -> Result<()> {
    let _editing = one_at_a_time();
    let (raw, before) = if settings_path.exists() {
        let raw = fs::read_to_string(settings_path)
            .with_context(|| format!("read T3 settings at {}", settings_path.display()))?;
        let before = serde_json::from_str(&raw).context("parse T3 settings.json")?;
        (Some(raw), before)
    } else if settings_path.parent().is_some_and(Path::exists) {
        (None, json!({}))
    } else {
        // Creating the folder would report success with no T3 Code there to read it.
        anyhow::bail!("T3 Code is not set up on this computer");
    };

    let mut root: Value = before.clone();
    let obj = root
        .as_object_mut()
        .ok_or_else(|| anyhow::anyhow!("T3 settings.json root must be a JSON object"))?;
    change(obj)?;
    if root == before {
        return Ok(());
    }

    if let Some(raw) = raw {
        fs::write(settings_path.with_extension("json.tokenshare.bak"), raw)
            .context("back up T3 settings.json")?;
    }
    let serialized = serde_json::to_string_pretty(&root)?;
    let tmp_path = settings_path.with_extension("json.tokenshare.tmp");
    fs::write(&tmp_path, serialized)?;
    fs::rename(&tmp_path, settings_path)?;
    Ok(())
}

fn map_in<'a>(root: &'a mut Map<String, Value>, key: &str) -> Result<&'a mut Map<String, Value>> {
    root.entry(key)
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or_else(|| anyhow::anyhow!("{key} must be a JSON object"))
}

fn edit_t3_map(
    settings_path: &Path,
    key: &str,
    change: impl FnOnce(&mut Map<String, Value>),
) -> Result<()> {
    edit_t3(settings_path, |root| {
        change(map_in(root, key)?);
        Ok(())
    })
}

/// A borrowed tool that belongs in T3 Code.
#[derive(Debug, Clone, PartialEq)]
pub struct T3Entry {
    pub provider_id: String,
    pub display_name: String,
    /// What the connector is started with: a grant or a squad's pool.
    pub grant_id: String,
}

/// What T3 Code has for TokenShare, compared with what it should have.
#[derive(Debug, Default, PartialEq)]
pub struct T3Match {
    /// Provider ids that aren't there.
    pub missing: Vec<String>,
    /// Provider ids that start the wrong program, or start it with the wrong arguments.
    pub outdated: Vec<String>,
    /// Provider ids switched off in T3 Code.
    pub switched_off: Vec<String>,
    pub usage_connected: bool,
}

fn quotas_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}/quotas")
}

fn has_usage_source(root: &Map<String, Value>, url: &str) -> bool {
    let sources = root.get("usageLimitSources").and_then(Value::as_object);
    sources.is_some_and(|s| s.values().any(|v| v.get("url").and_then(Value::as_str) == Some(url)))
}

fn starts_connector(entry: &Value, shim: &Path, grant_id: &str, port: u16) -> bool {
    entry["driver"] == "acpRegistry" && entry["config"] == connector_config(shim, grant_id, port)
}

/// Compares T3 Code's settings with what TokenShare needs there. Changes nothing.
pub fn inspect_t3(settings_path: &Path, entries: &[T3Entry], shim: &Path, port: u16) -> Result<T3Match> {
    let root: Value = if settings_path.exists() {
        let raw = fs::read_to_string(settings_path).context("T3 Code's settings can't be read")?;
        serde_json::from_str(&raw).context("T3 Code's settings.json isn't valid JSON")?
    } else {
        json!({})
    };
    let root = root.as_object().context("T3 Code's settings.json isn't a JSON object")?;
    let mut found = T3Match {
        usage_connected: has_usage_source(root, &quotas_url(port)),
        ..Default::default()
    };
    for entry in entries {
        let id = sanitize_t3_id(&entry.provider_id);
        match root.get("providerInstances").and_then(|p| p.get(&id)) {
            None => found.missing.push(id),
            Some(at) => {
                if !starts_connector(at, shim, &entry.grant_id, port) {
                    found.outdated.push(id.clone());
                }
                if at["enabled"] == json!(false) {
                    found.switched_off.push(id);
                }
            }
        }
    }
    Ok(found)
}

/// Adds or corrects TokenShare's own entries, in one edit with one backup. Names and switches the
/// user changed in T3 Code stay as they are. Returns the provider ids it changed.
pub fn repair_t3(settings_path: &Path, entries: &[T3Entry], shim: &Path, port: u16) -> Result<Vec<String>> {
    let mut changed = Vec::new();
    edit_t3(settings_path, |root| {
        let instances = map_in(root, "providerInstances")?;
        for entry in entries {
            let id = sanitize_t3_id(&entry.provider_id);
            match instances.get_mut(&id).and_then(Value::as_object_mut) {
                Some(at) => {
                    if starts_connector(&Value::Object(at.clone()), shim, &entry.grant_id, port) {
                        continue;
                    }
                    at.insert("driver".into(), "acpRegistry".into());
                    at.insert("config".into(), connector_config(shim, &entry.grant_id, port));
                }
                None => {
                    let new = provider_instance(&entry.display_name, shim, &entry.grant_id, port);
                    instances.insert(id.clone(), new);
                }
            }
            changed.push(id);
        }
        if !entries.is_empty() {
            let url = quotas_url(port);
            if !has_usage_source(root, &url) {
                map_in(root, "usageLimitSources")?.insert("tokenshare".into(), usage_source(&url));
            }
        }
        Ok(())
    })?;
    Ok(changed)
}

fn usage_source(url: &str) -> Value {
    json!({ "kind": "http", "label": "TokenShare", "url": url, "enabled": true })
}

fn connector_config(shim: &Path, grant_id: &str, port: u16) -> Value {
    let mut args = vec!["--grant".to_string(), grant_id.to_string()];
    if port != 4242 {
        args.push("--daemon-url".to_string());
        args.push(format!("http://127.0.0.1:{port}"));
    }
    json!({ "source": "local", "commandPath": shim.to_string_lossy(), "commandArgs": args })
}

fn provider_instance(display_name: &str, shim: &Path, grant_id: &str, port: u16) -> Value {
    json!({
        "driver": "acpRegistry",
        "displayName": display_name,
        "enabled": true,
        "usageAccess": "allowed",
        "config": connector_config(shim, grant_id, port)
    })
}

/// Adds TokenShare to T3 Code's usage providers, so borrowed limits show up there.
/// Leaves an entry that already reads this address alone, even one the user added or turned off.
pub fn upsert_t3_usage_source(settings_path: &Path, quotas_url: &str) -> Result<()> {
    edit_t3_map(settings_path, "usageLimitSources", |sources| {
        if sources.values().any(|s| s.get("url").and_then(Value::as_str) == Some(quotas_url)) {
            return;
        }
        sources.insert("tokenshare".into(), usage_source(quotas_url));
    })
}

/// Upserts a TokenShare Local ACP provider into T3 Code's `settings.json`.
pub fn upsert_t3_acp_provider(
    settings_path: &Path,
    provider_instance_id: &str,
    display_name: &str,
    shim_command_path: &Path,
    grant_id: &str,
    daemon_port: u16,
) -> Result<()> {
    let safe_id = sanitize_t3_id(provider_instance_id);
    let instance = provider_instance(display_name, shim_command_path, grant_id, daemon_port);
    edit_t3_map(settings_path, "providerInstances", |instances| {
        instances.insert(safe_id, instance);
    })
}

/// Removes a TokenShare provider instance from T3 Code's `settings.json`.
pub fn remove_t3_acp_provider(settings_path: &Path, provider_instance_id: &str) -> Result<bool> {
    if !settings_path.exists() {
        return Ok(false);
    }
    let _editing = one_at_a_time();
    let safe_id = sanitize_t3_id(provider_instance_id);
    let raw = fs::read_to_string(settings_path)?;
    let mut root: Value = serde_json::from_str(&raw)?;
    let removed = root
        .get_mut("providerInstances")
        .and_then(|v| v.as_object_mut())
        .and_then(|m| m.remove(&safe_id))
        .is_some();

    if removed {
        let serialized = serde_json::to_string_pretty(&root)?;
        let tmp_path = settings_path.with_extension("json.tokenshare.tmp");
        fs::write(&tmp_path, serialized)?;
        fs::rename(&tmp_path, settings_path)?;
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn adds_the_usage_source_once_and_respects_an_existing_one() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("settings.json");
        let url = "http://127.0.0.1:4242/quotas";
        let sources = || {
            let v: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
            v["usageLimitSources"].clone()
        };

        fs::write(&path, r#"{"compactIdleThreads":true}"#).unwrap();
        upsert_t3_usage_source(&path, url).unwrap();
        upsert_t3_usage_source(&path, url).unwrap();
        assert_eq!(sources()["tokenshare"]["kind"], json!("http"));
        assert_eq!(sources().as_object().unwrap().len(), 1);

        fs::write(&path, format!(r#"{{"usageLimitSources":{{"mine":{{"kind":"http","url":"{url}","enabled":false}}}}}}"#)).unwrap();
        upsert_t3_usage_source(&path, url).unwrap();
        assert!(sources().get("tokenshare").is_none());
        assert_eq!(sources()["mine"]["enabled"], json!(false));
    }

    #[test]
    fn repairs_only_its_own_entries_and_backs_up_once() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("settings.json");
        let shim = Path::new("/new/tokenshare-shim");
        let entry = |id: &str| T3Entry {
            provider_id: id.into(),
            display_name: format!("{id} name"),
            grant_id: format!("{id}-grant"),
        };
        let entries = [entry("ts-moved"), entry("ts-gone")];
        let original = r#"{"providerInstances":{
            "codex":{"driver":"codex"},
            "ts-moved":{"driver":"acpRegistry","displayName":"Mine","enabled":false,
              "config":{"source":"local","commandPath":"/old/tokenshare-shim","commandArgs":["--grant","ts-moved-grant"]}}}}"#;
        fs::write(&path, original).unwrap();

        let found = inspect_t3(&path, &entries, shim, 4242).unwrap();
        assert_eq!(found.missing, ["ts-gone"]);
        assert_eq!(found.outdated, ["ts-moved"]);
        assert_eq!(found.switched_off, ["ts-moved"]);
        assert!(!found.usage_connected);

        assert_eq!(repair_t3(&path, &entries, shim, 4242).unwrap(), ["ts-moved", "ts-gone"]);
        let found = inspect_t3(&path, &entries, shim, 4242).unwrap();
        assert!(found.missing.is_empty() && found.outdated.is_empty() && found.usage_connected);
        let after: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(after["providerInstances"]["codex"], json!({ "driver": "codex" }));
        assert_eq!(after["providerInstances"]["ts-moved"]["displayName"], "Mine");
        assert_eq!(after["providerInstances"]["ts-moved"]["enabled"], json!(false));

        // A second run has nothing to do, so the backup still holds the original.
        assert!(repair_t3(&path, &entries, shim, 4242).unwrap().is_empty());
        let backup = fs::read_to_string(path.with_extension("json.tokenshare.bak")).unwrap();
        assert_eq!(backup, original);

        fs::write(&path, "{ not json").unwrap();
        assert!(inspect_t3(&path, &entries, shim, 4242).is_err());
        assert!(repair_t3(&path, &entries, shim, 4242).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "{ not json");
    }

    #[test]
    fn does_not_pretend_to_configure_a_missing_t3_code() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("userdata").join("settings.json");
        assert!(upsert_t3_usage_source(&path, "http://127.0.0.1:4242/quotas").is_err());
        assert!(!path.parent().unwrap().exists());
    }

    #[test]
    fn upserts_and_removes_provider_preserving_existing_t3_settings() {
        let dir = TempDir::new().unwrap();
        let settings_path = dir.path().join("settings.json");
        fs::write(
            &settings_path,
            r#"{
              "compactIdleThreads": true,
              "providerInstances": {
                "claudeAgent": { "driver": "claudeAgent", "usageAccess": "allowed" }
              }
            }"#,
        )
        .unwrap();

        upsert_t3_acp_provider(
            &settings_path,
            "ts-jeremy-claude-123",
            "Jeremy's Claude",
            Path::new("C:\\bin\\tokenshare-shim.exe"),
            "grant-123",
            4242,
        )
        .unwrap();

        let parsed: Value =
            serde_json::from_str(&fs::read_to_string(&settings_path).unwrap()).unwrap();
        assert_eq!(parsed["compactIdleThreads"], json!(true));
        assert_eq!(parsed["providerInstances"]["claudeAgent"]["driver"], json!("claudeAgent"));
        assert_eq!(
            parsed["providerInstances"]["ts-jeremy-claude-123"]["driver"],
            json!("acpRegistry")
        );
        assert_eq!(
            parsed["providerInstances"]["ts-jeremy-claude-123"]["displayName"],
            json!("Jeremy's Claude")
        );
        assert_eq!(
            parsed["providerInstances"]["ts-jeremy-claude-123"]["config"]["commandArgs"],
            json!(["--grant", "grant-123"])
        );

        assert!(remove_t3_acp_provider(&settings_path, "ts-jeremy-claude-123").unwrap());
        let parsed_after: Value =
            serde_json::from_str(&fs::read_to_string(&settings_path).unwrap()).unwrap();
        assert!(parsed_after["providerInstances"]["ts-jeremy-claude-123"].is_null());
        assert_eq!(
            parsed_after["providerInstances"]["claudeAgent"]["driver"],
            json!("claudeAgent")
        );
    }
}
