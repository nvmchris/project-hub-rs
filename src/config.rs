// Loads launcher settings (hub.config.json) and the project registry
// (projects.json) from the folder the hub runs in. Both are git-ignored so
// local paths and the password hash never get committed.
use std::collections::{HashMap, HashSet};
use std::fs::OpenOptions;
use std::io::{ErrorKind, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::{Value, json};

use crate::auth;

const HUB_CONFIG: &str = "hub.config.json";
const PROJECTS: &str = "projects.json";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubConfig {
    #[serde(default = "default_host")]
    pub host: String,
    #[serde(default = "default_port")]
    pub port: u16,
    pub password_hash: String,
    pub session_secret: String,
}

fn default_host() -> String {
    "0.0.0.0".into()
}

fn default_port() -> u16 {
    8077
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: Option<String>,
    pub description: Option<String>,
    pub icon: Option<String>,
    pub cwd: Option<PathBuf>,
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    pub port: u16,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub view_only: bool,
    #[serde(default)]
    pub autostart: bool,
    #[serde(default)]
    pub links: Vec<Value>,
}

fn read_json(path: &Path) -> Result<Option<Value>, String> {
    let fail = |e: &dyn std::fmt::Display| format!("Could not read {}: {e}", path.display());
    match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).map(Some).map_err(|e| fail(&e)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(fail(&e)),
    }
}

/// Launcher settings plus the password hash and session secret. `None` means
/// the hub has not been set up yet (run `project-hub set-password`).
pub fn load_hub_config(root: &Path) -> Result<Option<HubConfig>, String> {
    let Some(value) = read_json(&root.join(HUB_CONFIG))? else {
        return Ok(None);
    };
    serde_json::from_value(value)
        .map(Some)
        .map_err(|e| format!("Invalid {HUB_CONFIG}: {e}"))
}

/// The projects the hub can start. An absent or empty file is valid: the
/// dashboard simply shows no projects yet.
pub fn load_projects(root: &Path) -> Result<Vec<Project>, String> {
    let data = read_json(&root.join(PROJECTS))?;
    let list = data
        .as_ref()
        .and_then(|d| d.get("projects"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    validate_projects(list)
}

/// Fails fast on a broken registry so mistakes show at startup, not on click.
pub fn validate_projects(list: Vec<Value>) -> Result<Vec<Project>, String> {
    let mut seen = HashSet::new();
    let mut projects = Vec::new();
    for p in list {
        let id = p
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("(no id)")
            .to_string();
        let field = |key: &str| p.get(key).filter(|v| !v.is_null());
        let given = |key: &str| field(key).is_some_and(is_truthy);
        let bool_or_missing = |key: &str| field(key).is_none_or(Value::is_boolean);

        if !bool_or_missing("viewOnly") {
            return Err(format!("Project \"{id}\": viewOnly must be true or false."));
        }
        // View-only projects run on their own (e.g. a systemd service): the hub
        // only opens them, so it needs no command to start them.
        let view_only = given("viewOnly");
        if !given("id") || !given("port") || (!view_only && (!given("command") || !given("cwd"))) {
            return Err(format!(
                "Project \"{id}\" needs id and port, plus cwd and command unless viewOnly."
            ));
        }
        if field("icon").is_some_and(|v| !v.is_string()) {
            return Err(format!(
                "Project \"{id}\": icon must be a string (an emoji or short text)."
            ));
        }
        if !bool_or_missing("autostart") {
            return Err(format!(
                "Project \"{id}\": autostart must be true or false."
            ));
        }
        if field("links").is_some_and(|links| !valid_links(links)) {
            return Err(format!(
                "Project \"{id}\": links must be a list of {{label, url}} with http(s) urls."
            ));
        }
        if !seen.insert(id.clone()) {
            return Err(format!("Duplicate project id: {id}"));
        }
        projects.push(serde_json::from_value(p).map_err(|e| format!("Project \"{id}\": {e}"))?);
    }
    Ok(projects)
}

fn is_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn valid_links(links: &Value) -> bool {
    links.as_array().is_some_and(|list| {
        list.iter().all(|l| {
            l["label"].as_str().is_some_and(|s| !s.is_empty())
                && l["url"]
                    .as_str()
                    .is_some_and(|u| u.starts_with("http://") || u.starts_with("https://"))
        })
    })
}

/// Interactive setup: asks for a password (hidden input) and writes
/// hub.config.json. Re-run any time to change the password; host, port and
/// the session secret (so active sessions survive) are kept.
pub fn set_password(root: &Path) -> Result<(), String> {
    let path = root.join(HUB_CONFIG);
    let current = read_json(&path).ok().flatten();
    let keep = |key: &str| current.as_ref().and_then(|c| c.get(key)).cloned();
    let ask = |q: &str| rpassword::prompt_password(q).map_err(|e| e.to_string());

    let password = ask("Choose a launcher password: ")?;
    if password.chars().count() < 6 {
        return Err("Password must be at least 6 characters.".into());
    }
    if ask("Confirm password: ")? != password {
        return Err("Passwords did not match.".into());
    }

    let config = json!({
        "host": keep("host").unwrap_or_else(|| json!(default_host())),
        "port": keep("port").unwrap_or_else(|| json!(default_port())),
        "passwordHash": auth::hash_password(&password),
        "sessionSecret": keep("sessionSecret").unwrap_or_else(|| json!(auth::new_session_secret())),
    });
    let text = serde_json::to_string_pretty(&config).expect("JSON value") + "\n";
    OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&path)
        .and_then(|mut f| f.write_all(text.as_bytes()))
        .map_err(|e| format!("Could not write {}: {e}", path.display()))?;

    println!("Saved {}", path.display());
    println!(
        "Launcher will listen on {}:{}.",
        config["host"], config["port"]
    );
    println!("Start it with:  project-hub");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(projects: Value) -> Result<Vec<Project>, String> {
        validate_projects(projects.as_array().unwrap().clone())
    }

    fn base() -> Value {
        json!({ "id": "app", "cwd": "/tmp", "command": "npm", "port": 8100 })
    }

    fn with(extra: Value) -> Value {
        let mut p = base();
        p.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        p
    }

    fn err(projects: Value) -> String {
        check(projects).unwrap_err()
    }

    #[test]
    fn accepts_a_project_with_or_without_an_icon() {
        assert!(check(json!([base()])).is_ok());
        assert!(check(json!([with(json!({ "icon": "📡" }))])).is_ok());
    }

    #[test]
    fn a_view_only_project_needs_no_command_or_cwd() {
        assert!(check(json!([{ "id": "svc", "port": 8104, "viewOnly": true }])).is_ok());
        assert!(err(json!([{ "id": "svc", "port": 8104 }])).contains("cwd and command"));
        assert!(err(json!([with(json!({ "viewOnly": "yes" }))])).contains("viewOnly must be"));
    }

    #[test]
    fn rejects_a_non_string_icon() {
        assert!(err(json!([with(json!({ "icon": 42 }))])).contains("icon must be a string"));
    }

    #[test]
    fn rejects_missing_required_fields_and_duplicate_ids() {
        assert!(err(json!([{ "id": "x" }])).contains("needs id and port, plus cwd and command"));
        assert!(err(json!([base(), base()])).contains("Duplicate project id"));
    }

    #[test]
    fn validates_autostart_and_links() {
        let links = json!([{ "label": "Wake", "url": "https://pi.example/music" }]);
        assert!(check(json!([with(json!({ "autostart": true, "links": links }))])).is_ok());
        assert!(err(json!([with(json!({ "autostart": "yes" }))])).contains("autostart must be"));
        assert!(err(json!([with(json!({ "links": "x" }))])).contains("links must be"));
        let bad = json!([{ "label": "x", "url": "javascript:alert(1)" }]);
        assert!(err(json!([with(json!({ "links": bad }))])).contains("http(s)"));
    }
}
