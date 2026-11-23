// Starts, stops and tracks project processes. Each project runs in its own
// process group so the whole tree (e.g. npm -> node) can be stopped cleanly.
//
// Apps must survive a restart of the hub itself, so:
// - output goes to a log file per project, not to pipes the hub owns;
// - running apps are recorded in a state file and adopted again on start.
//   A pid is only adopted when it still belongs to the same process (same boot,
//   same process start time), so a reused pid is never mistaken for an app.
use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::{SocketAddr, TcpStream};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::config::Project;

const LOG_LINES: usize = 200;
const LOG_TAIL_BYTES: u64 = 64 * 1024;
const PORT_CHECK_TIMEOUT: Duration = Duration::from_millis(800);
const STOP_GRACE: Duration = Duration::from_millis(2500);

struct Entry {
    pid: Option<i32>,
    identity: Option<String>,
    state: &'static str, // starting | running | stopping | exited | error
    started_at: u64,
    exit_info: Value,
}

/// One line of `.state/running.json`.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Saved {
    pid: i32,
    identity: String,
    started_at: u64,
}

type State = HashMap<String, Entry>;

pub struct Manager {
    projects: HashMap<String, Project>,
    state: Mutex<State>,
    /// Where logs and the running-apps file live; `None` persists nothing (tests).
    state_dir: Option<PathBuf>,
}

impl Manager {
    pub fn new(projects: Vec<Project>, state_dir: Option<PathBuf>) -> std::io::Result<Arc<Self>> {
        if let Some(dir) = &state_dir {
            fs::create_dir_all(dir.join("logs"))?;
        }
        let manager = Arc::new(Self {
            projects: projects.into_iter().map(|p| (p.id.clone(), p)).collect(),
            state: Mutex::default(),
            state_dir,
        });
        manager.adopt();
        Ok(manager)
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn log_path(&self, id: &str) -> Option<PathBuf> {
        Some(
            self.state_dir
                .as_ref()?
                .join("logs")
                .join(format!("{id}.log")),
        )
    }

    /// Starts the project unless it already runs. A failed start is recorded
    /// as state "error" and also returned.
    pub fn start(self: &Arc<Self>, id: &str) -> Result<(), String> {
        let project = self
            .projects
            .get(id)
            .ok_or(format!("Unknown project: {id}"))?;
        let mut state = self.lock();
        if state.get(id).is_some_and(is_alive) {
            return Ok(()); // already starting/running
        }

        let mut cmd = Command::new(project.command.as_deref().unwrap_or_default());
        cmd.args(&project.args)
            .envs(&project.env)
            .env("PORT", project.port.to_string())
            // Many frameworks read HOST; bind all interfaces so the app is
            // reachable over the tailnet, not just loopback.
            .env("HOST", "0.0.0.0")
            .stdin(Stdio::null())
            .process_group(0); // own group: killable as a tree, outlives the hub
        if let Some(cwd) = &project.cwd {
            cmd.current_dir(cwd);
        }
        let log = self.log_path(id).and_then(|p| File::create(p).ok());
        match log.and_then(|f| Some((f.try_clone().ok()?, f))) {
            Some((out, err)) => cmd.stdout(out).stderr(err),
            None => cmd.stdout(Stdio::null()).stderr(Stdio::null()),
        };

        let result = match cmd.spawn() {
            Ok(child) => {
                let pid = child.id() as i32;
                state.insert(
                    id.into(),
                    entry(Some(pid), process_identity(pid), "starting"),
                );
                let manager = Arc::clone(self);
                let id = id.to_string();
                thread::spawn(move || manager.watch(&id, pid, child));
                Ok(())
            }
            Err(e) => {
                let mut failed = entry(None, None, "error");
                failed.exit_info = json!({ "error": e.to_string() });
                state.insert(id.into(), failed);
                self.log(id, &format!("[launcher] failed to start: {e}"));
                Err(e.to_string())
            }
        };
        self.save(&state);
        result
    }

    /// Waits for a started child and records how it ended.
    fn watch(&self, id: &str, pid: i32, mut child: Child) {
        let status = child.wait().ok();
        let mut state = self.lock();
        let Some(entry) = state.get_mut(id).filter(|e| e.pid == Some(pid)) else {
            return; // already handled by stop()
        };
        let code = status.and_then(|s| s.code());
        let signal = status.and_then(|s| s.signal()).map(signal_name);
        entry.state = "exited";
        entry.pid = None;
        entry.exit_info = json!({ "code": code, "signal": signal });
        self.log(
            id,
            &format!(
                "[launcher] process exited (code={}, signal={})",
                or_null(code),
                or_null(signal)
            ),
        );
        self.save(&state);
    }

    pub fn stop(&self, id: &str) {
        let pid = {
            let mut state = self.lock();
            let Some(entry) = state.get_mut(id).filter(|e| is_alive(e)) else {
                return;
            };
            entry.state = "stopping";
            entry.pid.expect("alive entries have a pid")
        };
        signal_group(pid, libc::SIGTERM);
        // Give it a moment, then force-kill if still alive.
        let deadline = Instant::now() + STOP_GRACE;
        while Instant::now() < deadline && is_pid_alive(pid) {
            thread::sleep(Duration::from_millis(100));
        }
        if is_pid_alive(pid) {
            signal_group(pid, libc::SIGKILL);
        }
        let mut state = self.lock();
        if let Some(entry) = state.get_mut(id)
            && entry.pid == Some(pid)
        {
            entry.state = "exited";
            entry.pid = None;
            entry.exit_info = json!({ "signal": "SIGTERM" });
            self.log(id, "[launcher] stopped");
        }
        self.save(&state);
    }

    pub fn stop_all(&self) {
        let ids: Vec<String> = self.lock().keys().cloned().collect();
        thread::scope(|s| {
            for id in &ids {
                s.spawn(|| self.stop(id));
            }
        });
    }

    /// Combines process liveness with an actual TCP check on the port, so the
    /// UI shows "running" only once the app really accepts connections.
    pub fn status(&self, id: &str) -> Value {
        let port_open = self.projects.get(id).is_some_and(|p| is_port_open(p.port));
        let mut state = self.lock();
        let (alive, mut current, started_at, exit_info) = match state.get_mut(id) {
            None => (false, "stopped", Value::Null, Value::Null),
            Some(entry) => {
                let alive = is_alive(entry);
                let gone = !alive && matches!(entry.state, "starting" | "running");
                if gone {
                    // An adopted process has no exit watcher; notice here that it is gone.
                    entry.state = "exited";
                    entry.pid = None;
                }
                let info = (
                    alive,
                    entry.state,
                    json!(entry.started_at),
                    entry.exit_info.clone(),
                );
                if gone {
                    self.save(&state);
                }
                info
            }
        };
        if alive && current != "stopping" && port_open {
            current = "running";
        }
        // Port served by a process the hub did not start (e.g. a systemd
        // service): show it as running so it can be opened, but not stopped.
        let external = port_open && !alive;
        if external {
            current = "running";
        }
        json!({
            "id": id,
            "state": current,
            "external": external,
            "portOpen": port_open,
            "startedAt": started_at,
            "exitInfo": exit_info,
        })
    }

    pub fn logs(&self, id: &str) -> Vec<String> {
        let Some(text) = self
            .log_path(id)
            .and_then(|p| read_tail(&p, LOG_TAIL_BYTES).ok())
        else {
            return Vec::new();
        };
        let lines: Vec<String> = text
            .split('\n')
            .filter(|l| !l.trim().is_empty())
            .map(String::from)
            .collect();
        lines[lines.len().saturating_sub(LOG_LINES)..].to_vec()
    }

    fn log(&self, id: &str, line: &str) {
        if let Some(path) = self.log_path(id) {
            // Logging must never break process management.
            let file = OpenOptions::new().create(true).append(true).open(path);
            let _ = file.and_then(|mut f| writeln!(f, "{line}"));
        }
    }

    /// Persists what is running so a restarted hub can find it again.
    fn save(&self, state: &State) {
        let Some(dir) = &self.state_dir else { return };
        let running: BTreeMap<&str, Saved> = state
            .iter()
            .filter_map(|(id, e)| {
                let saved = Saved {
                    pid: e.pid?,
                    identity: e.identity.clone()?,
                    started_at: e.started_at,
                };
                Some((id.as_str(), saved))
            })
            .collect();
        let text = serde_json::to_string_pretty(&running).expect("serialisable") + "\n";
        if let Err(e) = fs::write(dir.join("running.json"), text) {
            eprintln!("Could not save running apps: {e}");
        }
    }

    fn adopt(&self) {
        let Some(dir) = &self.state_dir else { return };
        let saved: HashMap<String, Saved> = fs::read_to_string(dir.join("running.json"))
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default(); // first start or unreadable: nothing to adopt
        let mut state = self.lock();
        for (id, s) in saved {
            let mut adopted = entry(Some(s.pid), Some(s.identity), "running");
            adopted.started_at = s.started_at;
            if self.projects.contains_key(&id) && is_alive(&adopted) {
                state.insert(id, adopted);
            }
        }
        self.save(&state); // drop entries that are gone
    }
}

/// Starts the projects flagged `autostart` that are not running yet, one
/// `delay` apart. Returns the ids it started.
pub fn autostart(manager: &Arc<Manager>, projects: &[Project], delay: Duration) -> Vec<String> {
    let mut started = Vec::new();
    for (i, p) in projects
        .iter()
        .filter(|p| p.autostart && !p.view_only)
        .enumerate()
    {
        if manager.status(&p.id)["state"] == "running" {
            println!("Autostart: {} is already running", p.id);
            continue;
        }
        if i > 0 {
            thread::sleep(delay); // spread the load on small machines
        }
        match manager.start(&p.id) {
            Ok(()) => {
                println!("Autostart: started {}", p.id);
                started.push(p.id.clone());
            }
            Err(e) => eprintln!("Autostart: could not start {}: {e}", p.id),
        }
    }
    started
}

/// Powers off this PC. Allowed without a password for the user's own systemd
/// service by logind's default polkit policy on most desktops.
pub fn power_off() {
    let result = Command::new("systemctl")
        .arg("poweroff")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn();
    if let Err(e) = result {
        eprintln!("Power off failed: {e}");
    }
}

fn entry(pid: Option<i32>, identity: Option<String>, state: &'static str) -> Entry {
    let started_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    Entry {
        pid,
        identity,
        state,
        started_at: started_at as u64,
        exit_info: Value::Null,
    }
}

fn is_alive(entry: &Entry) -> bool {
    // Without /proc both identities are None: only processes this hub spawned
    // itself are tracked then (save() never persists them, so nothing is adopted).
    entry
        .pid
        .is_some_and(|pid| is_pid_alive(pid) && process_identity(pid) == entry.identity)
}

fn signal_group(pid: i32, signal: i32) {
    // SAFETY: kill() has no memory effects; a gone group just returns an error.
    unsafe { libc::kill(-pid, signal) };
}

fn is_pid_alive(pid: i32) -> bool {
    // SAFETY: signal 0 only checks that the process exists.
    let exists = unsafe { libc::kill(pid, 0) } == 0;
    exists || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// Boot id + start time (clock ticks since boot) of a process, from /proc.
/// Together they identify one specific process; `None` where /proc is missing.
fn process_identity(pid: i32) -> Option<String> {
    let boot_id = fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // Fields after the "(comm)" part; starttime is field 22 overall.
    let rest = stat.get(stat.rfind(')')? + 2..)?;
    let start_time = rest.split(' ').nth(19)?;
    Some(format!("{}:{start_time}", boot_id.trim()))
}

fn signal_name(signal: i32) -> String {
    let name = match signal {
        libc::SIGHUP => "SIGHUP",
        libc::SIGINT => "SIGINT",
        libc::SIGQUIT => "SIGQUIT",
        libc::SIGABRT => "SIGABRT",
        libc::SIGKILL => "SIGKILL",
        libc::SIGSEGV => "SIGSEGV",
        libc::SIGPIPE => "SIGPIPE",
        libc::SIGTERM => "SIGTERM",
        n => return format!("SIG{n}"),
    };
    name.into()
}

fn or_null<T: ToString>(value: Option<T>) -> String {
    value.map_or("null".into(), |v| v.to_string())
}

fn read_tail(path: &Path, max_bytes: u64) -> std::io::Result<String> {
    let mut file = File::open(path)?;
    let size = file.metadata()?.len();
    file.seek(SeekFrom::Start(size.saturating_sub(max_bytes)))?;
    let mut buf = Vec::new();
    file.read_to_end(&mut buf)?;
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

fn is_port_open(port: u16) -> bool {
    TcpStream::connect_timeout(
        &SocketAddr::from(([127, 0, 0, 1], port)),
        PORT_CHECK_TIMEOUT,
    )
    .is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    fn project(value: Value) -> Project {
        serde_json::from_value(value).unwrap()
    }

    // Manager tests run one at a time: a child forked by one test briefly holds
    // copies of another test's sockets, which keeps a closed port open.
    static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());

    fn free_port() -> u16 {
        TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port()
    }

    fn temp_state_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("hub-state-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    fn wait_for(check: impl Fn() -> bool) -> bool {
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if check() {
                return true;
            }
            thread::sleep(Duration::from_millis(50));
        }
        false
    }

    fn running_json(dir: &Path) -> Value {
        serde_json::from_str(&fs::read_to_string(dir.join("running.json")).unwrap()).unwrap()
    }

    // A tiny app: logs a line and serves its port, like a real project.
    fn app_project(port: u16) -> Project {
        project(json!({
            "id": "app",
            "port": port,
            "cwd": std::env::temp_dir(),
            "command": "sh",
            "args": ["-c", "echo hello from app; exec python3 -m http.server --bind 127.0.0.1 \"$PORT\""],
        }))
    }

    #[test]
    fn a_port_served_outside_the_hub_shows_as_running_and_external() {
        let _serial = ONE_AT_A_TIME.lock();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let manager =
            Manager::new(vec![project(json!({ "id": "svc", "port": port }))], None).unwrap();

        let running = manager.status("svc");
        assert_eq!(running["state"], "running");
        assert_eq!(running["external"], true);

        drop(listener);
        let stopped = manager.status("svc");
        assert_eq!(stopped["state"], "stopped");
        assert_eq!(stopped["external"], false);
    }

    #[test]
    fn a_restarted_hub_adopts_running_apps_and_can_still_stop_them() {
        let _serial = ONE_AT_A_TIME.lock();
        let dir = temp_state_dir("adopt");
        let app = app_project(free_port());

        let first = Manager::new(vec![app.clone()], Some(dir.clone())).unwrap();
        first.start("app").unwrap();
        assert!(wait_for(|| first.status("app")["state"] == "running"));
        assert!(wait_for(|| first
            .logs("app")
            .contains(&"hello from app".to_string())));
        let pid = running_json(&dir)["app"]["pid"].as_i64().unwrap() as i32;

        // "Restart": a fresh manager on the same state dir.
        let second = Manager::new(vec![app], Some(dir.clone())).unwrap();
        let adopted = second.status("app");
        assert_eq!(adopted["state"], "running");
        assert_eq!(
            adopted["external"], false,
            "adopted apps can be stopped, not external"
        );
        assert!(second.logs("app").contains(&"hello from app".to_string()));

        second.stop("app");
        assert!(wait_for(|| second.status("app")["state"] == "exited"));
        assert!(wait_for(|| !is_pid_alive(pid)));
        assert_eq!(running_json(&dir), json!({}));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn never_adopts_a_pid_that_now_belongs_to_another_process() {
        let _serial = ONE_AT_A_TIME.lock();
        let dir = temp_state_dir("reused-pid");
        fs::create_dir_all(&dir).unwrap();
        // Our own pid is alive, but its identity does not match what was saved.
        let saved = json!({ "app": { "pid": std::process::id(), "identity": "other-boot:123", "startedAt": 1 } });
        fs::write(dir.join("running.json"), saved.to_string()).unwrap();

        let manager = Manager::new(vec![app_project(free_port())], Some(dir.clone())).unwrap();
        assert_eq!(manager.status("app")["state"], "stopped");
        assert_eq!(running_json(&dir), json!({}));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn autostart_skips_view_only_and_already_running_projects() {
        let _serial = ONE_AT_A_TIME.lock();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let busy = listener.local_addr().unwrap().port();
        let projects = vec![
            project(
                json!({ "id": "view", "port": free_port(), "viewOnly": true, "autostart": true }),
            ),
            project(
                json!({ "id": "svc", "port": busy, "cwd": "/", "command": "true", "autostart": true }),
            ),
            project(json!({ "id": "off", "port": free_port(), "cwd": "/", "command": "true" })),
        ];
        let manager = Manager::new(projects.clone(), None).unwrap();
        assert!(autostart(&manager, &projects, Duration::ZERO).is_empty());
    }

    #[test]
    fn a_failed_start_is_reported_as_error() {
        let _serial = ONE_AT_A_TIME.lock();
        let p = project(
            json!({ "id": "bad", "port": free_port(), "cwd": "/", "command": "/no/such/binary" }),
        );
        let manager = Manager::new(vec![p], None).unwrap();
        assert!(manager.start("bad").is_err());
        let status = manager.status("bad");
        assert_eq!(status["state"], "error");
        assert!(status["exitInfo"]["error"].is_string());
    }
}
