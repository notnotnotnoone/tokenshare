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

/// Reads T3 Code's settings, lets `change` edit one of its maps, and saves them atomically.
/// Preserves everything else and writes a `.tokenshare.bak` backup before modifying.
fn edit_t3_map(
    settings_path: &Path,
    key: &str,
    change: impl FnOnce(&mut Map<String, Value>),
) -> Result<()> {
    let _editing = one_at_a_time();
    let mut root: Value = if settings_path.exists() {
        let raw = fs::read_to_string(settings_path)
            .with_context(|| format!("read T3 settings at {}", settings_path.display()))?;
        let backup_path = settings_path.with_extension("json.tokenshare.bak");
        let _ = fs::write(&backup_path, &raw);
        serde_json::from_str(&raw).context("parse T3 settings.json")?
    } else if settings_path.parent().is_some_and(Path::exists) {
        json!({})
    } else {
        // Creating the folder would report success with no T3 Code there to read it.
        anyhow::bail!("T3 Code is not set up on this computer");
    };

    let obj = root
        .as_object_mut()
        .ok_or_else(|| anyhow::anyhow!("T3 settings.json root must be a JSON object"))?;

    let map = obj
        .entry(key)
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or_else(|| anyhow::anyhow!("{key} must be a JSON object"))?;
    change(map);

    let serialized = serde_json::to_string_pretty(&root)?;
    let tmp_path = settings_path.with_extension("json.tokenshare.tmp");
    fs::write(&tmp_path, serialized)?;
    fs::rename(&tmp_path, settings_path)?;
    Ok(())
}

/// Adds TokenShare to T3 Code's usage providers, so borrowed limits show up there.
/// Leaves an entry that already reads this address alone, even one the user added or turned off.
pub fn upsert_t3_usage_source(settings_path: &Path, quotas_url: &str) -> Result<()> {
    edit_t3_map(settings_path, "usageLimitSources", |sources| {
        if sources.values().any(|s| s.get("url").and_then(Value::as_str) == Some(quotas_url)) {
            return;
        }
        sources.insert(
            "tokenshare".into(),
            json!({ "kind": "http", "label": "TokenShare", "url": quotas_url, "enabled": true }),
        );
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
    let mut args = vec!["--grant".to_string(), grant_id.to_string()];
    if daemon_port != 4242 {
        args.push("--daemon-url".to_string());
        args.push(format!("http://127.0.0.1:{}", daemon_port));
    }

    let instance = json!({
        "driver": "acpRegistry",
        "displayName": display_name,
        "enabled": true,
        "usageAccess": "allowed",
        "config": {
            "source": "local",
            "commandPath": shim_command_path.to_string_lossy(),
            "commandArgs": args
        }
    });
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
