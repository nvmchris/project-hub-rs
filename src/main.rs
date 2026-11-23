// Project Hub: a password-gated web launcher. Serves a login page and a
// dashboard, and exposes a small JSON API to start/stop registered projects.
// Runs from the project folder: config files, public/ and .state/ live there.
mod auth;
mod config;
mod manager;

use std::error::Error;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use serde_json::{Value, json};
use signal_hook::consts::{SIGINT, SIGTERM};
use tiny_http::{Header, Method, Request, Response, Server};

use config::{HubConfig, Project};
use manager::Manager;

type Reply = Response<Cursor<Vec<u8>>>;

const MAX_BODY_BYTES: u64 = 1_000_000;

// Files served without a login: page assets, plus what Android needs to
// install the hub as an app (it fetches the manifest and icons without the
// session cookie). URL path -> file inside public/.
const PUBLIC_FILES: &[(&str, &str)] = &[
    ("/static/styles.css", "styles.css"),
    ("/static/app.js", "app.js"),
    ("/static/pwa.js", "pwa.js"),
    ("/manifest.webmanifest", "manifest.webmanifest"),
    ("/sw.js", "sw.js"),
    ("/offline.html", "offline.html"),
    ("/icons/icon-192.png", "icons/icon-192.png"),
    ("/icons/icon-512.png", "icons/icon-512.png"),
    (
        "/icons/icon-maskable-512.png",
        "icons/icon-maskable-512.png",
    ),
];

struct App {
    hub: HubConfig,
    projects: Vec<Project>,
    manager: Arc<Manager>,
    public_dir: PathBuf,
}

fn main() {
    let result =
        std::env::current_dir()
            .map_err(Into::into)
            .and_then(|root| match std::env::args().nth(1).as_deref() {
                None => run(&root),
                Some("set-password") => config::set_password(&root).map_err(Into::into),
                Some(other) => Err(format!(
                    "Unknown command: {other}\nUsage: project-hub [set-password]"
                )
                .into()),
            });
    if let Err(e) = result {
        eprintln!("{e}");
        std::process::exit(1);
    }
}

fn run(root: &Path) -> Result<(), Box<dyn Error>> {
    let Some(hub) = config::load_hub_config(root)? else {
        return Err("Not set up yet. Run:  project-hub set-password".into());
    };
    let projects = config::load_projects(root)?;
    // Logs and the list of running apps live here, so apps survive a hub restart.
    let manager = Manager::new(projects.clone(), Some(root.join(".state")))?;
    let server = Server::http((hub.host.as_str(), hub.port))
        .map_err(|e| format!("Could not listen on {}:{}: {e}", hub.host, hub.port))?;
    handle_signals(Arc::clone(&manager))?;

    println!("Project Hub running at http://{}:{}", hub.host, hub.port);
    let ids: Vec<&str> = projects.iter().map(|p| p.id.as_str()).collect();
    println!(
        "Projects registered: {}",
        if ids.is_empty() {
            "(none)".into()
        } else {
            ids.join(", ")
        }
    );

    // Adoption already happened in Manager::new; now fill the gaps.
    let (m, p) = (Arc::clone(&manager), projects.clone());
    thread::spawn(move || manager::autostart(&m, &p, Duration::from_secs(1)));

    let app = Arc::new(App {
        hub,
        projects,
        manager,
        public_dir: root.join("public"),
    });
    for request in server.incoming_requests() {
        let app = Arc::clone(&app);
        thread::spawn(move || handle(&app, request));
    }
    Ok(())
}

// SIGTERM (systemctl stop/restart) leaves running apps alone: the next start
// adopts them again. Ctrl+C in a terminal (SIGINT) still stops them.
fn handle_signals(manager: Arc<Manager>) -> std::io::Result<()> {
    let mut signals = signal_hook::iterator::Signals::new([SIGINT, SIGTERM])?;
    thread::spawn(move || {
        if let Some(signal) = signals.forever().next() {
            if signal == SIGTERM {
                println!(
                    "Shutting down, apps keep running and will be picked up on the next start."
                );
            } else {
                println!("\nShutting down, stopping projects...");
                manager.stop_all();
            }
            std::process::exit(0);
        }
    });
    Ok(())
}

fn handle(app: &App, mut request: Request) {
    let (reply, power_off) = route(app, &mut request);
    // A dropped connection is not our problem; there is no one left to tell.
    let _ = request.respond(reply);
    if power_off {
        // Answered first so the phone sees the confirmation before the PC goes down.
        println!("Power off requested from the dashboard, stopping projects...");
        app.manager.stop_all();
        manager::power_off();
    }
}

/// Returns the reply, plus whether to power off the PC once it is sent.
fn route(app: &App, req: &mut Request) -> (Reply, bool) {
    let url = req.url().to_string();
    let path = url.split('?').next().unwrap_or("/");
    let get = *req.method() == Method::Get;
    let post = *req.method() == Method::Post;

    // --- Public routes ---
    if path == "/login" && get {
        return (serve_file(app, "login.html"), false);
    }
    if path == "/login" && post {
        let Some(body) = read_body(req) else {
            return (send(413, json!({ "error": "Body too large" })), false);
        };
        let password = form_urlencoded::parse(body.as_bytes())
            .find(|(key, _)| key == "password")
            .map(|(_, value)| value.into_owned())
            .unwrap_or_default();
        let reply = if auth::verify_password(&password, &app.hub.password_hash) {
            let token = auth::create_session_token(&app.hub.session_secret);
            redirect("/", Some(auth::session_cookie(&token)))
        } else {
            redirect("/login?error=1", None)
        };
        return (reply, false);
    }
    if path == "/logout" {
        return (redirect("/login", Some(auth::clear_cookie())), false);
    }
    if get && let Some((_, file)) = PUBLIC_FILES.iter().find(|(p, _)| *p == path) {
        return (serve_file(app, file), false);
    }

    // --- Everything below requires a valid session ---
    if !is_authed(app, req) {
        if path.starts_with("/api/") {
            return (send(401, json!({ "error": "Not authenticated" })), false);
        }
        return (redirect("/login", None), false);
    }
    if path == "/" && get {
        return (serve_file(app, "app.html"), false);
    }

    // --- API ---
    if path == "/api/projects" && get {
        return (send(200, json!({ "projects": project_list(app) })), false);
    }
    if path == "/api/power/off" && post {
        return (send(202, json!({ "ok": true })), true);
    }
    if let Some((id, action)) = project_route(path) {
        return (project_action(app, &id, action, get, post), false);
    }
    (send(404, json!({ "error": "Not found" })), false)
}

/// `/api/projects/<id>/<action>` -> (decoded id, action).
fn project_route(path: &str) -> Option<(String, &str)> {
    let (raw_id, action) = path.strip_prefix("/api/projects/")?.split_once('/')?;
    if raw_id.is_empty() || action.contains('/') {
        return None;
    }
    let id = percent_encoding::percent_decode_str(raw_id)
        .decode_utf8()
        .ok()?;
    Some((id.into_owned(), action))
}

fn project_action(app: &App, id: &str, action: &str, get: bool, post: bool) -> Reply {
    let known = || app.projects.iter().find(|p| p.id == id);
    match (action, get, post) {
        ("start" | "stop", _, true) => {
            let Some(project) = known() else {
                return send(404, json!({ "error": "Unknown project" }));
            };
            if project.view_only {
                return send(403, json!({ "error": "Project is view-only" }));
            }
            if action == "start" {
                // A failed start shows up in the status as state "error".
                let _ = app.manager.start(id);
            } else {
                app.manager.stop(id);
            }
            send(200, app.manager.status(id))
        }
        ("logs", true, _) => match known() {
            Some(_) => send(200, json!({ "logs": app.manager.logs(id) })),
            None => send(404, json!({ "error": "Unknown project" })),
        },
        _ => send(404, json!({ "error": "Not found" })),
    }
}

/// Every project with its live status; port checks run in parallel.
fn project_list(app: &App) -> Vec<Value> {
    thread::scope(|s| {
        let handles: Vec<_> = app
            .projects
            .iter()
            .map(|p| {
                s.spawn(move || {
                    let mut card = json!({
                        "id": p.id,
                        "name": p.name.as_deref().unwrap_or(&p.id),
                        "description": p.description.as_deref().unwrap_or(""),
                        "icon": p.icon.as_deref().unwrap_or(""),
                        "port": p.port,
                        "viewOnly": p.view_only,
                        "links": p.links,
                    });
                    if let (Some(card), Value::Object(status)) =
                        (card.as_object_mut(), app.manager.status(&p.id))
                    {
                        card.extend(status);
                    }
                    card
                })
            })
            .collect();
        handles
            .into_iter()
            .map(|h| h.join().expect("status thread"))
            .collect()
    })
}

fn is_authed(app: &App, req: &Request) -> bool {
    req.headers()
        .iter()
        .find(|h| h.field.equiv("Cookie"))
        .and_then(|h| auth::parse_cookies(h.value.as_str()).remove(auth::COOKIE_NAME))
        .is_some_and(|token| auth::verify_session_token(&token, &app.hub.session_secret))
}

/// The request body, or `None` when it is too large or unreadable.
fn read_body(req: &mut Request) -> Option<String> {
    let mut body = String::new();
    req.as_reader()
        .take(MAX_BODY_BYTES + 1)
        .read_to_string(&mut body)
        .ok()?;
    (body.len() as u64 <= MAX_BODY_BYTES).then_some(body)
}

fn serve_file(app: &App, name: &str) -> Reply {
    match std::fs::read(app.public_dir.join(name)) {
        Ok(bytes) => {
            Response::from_data(bytes).with_header(header("Content-Type", content_type(name)))
        }
        Err(_) => send(404, json!({ "error": "Not found" })),
    }
}

fn content_type(name: &str) -> &'static str {
    match name.rsplit_once('.').map(|(_, ext)| ext) {
        Some("html") => "text/html; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("js") => "text/javascript; charset=utf-8",
        Some("json") => "application/json",
        Some("webmanifest") => "application/manifest+json",
        Some("png") => "image/png",
        Some("svg") => "image/svg+xml",
        Some("ico") => "image/x-icon",
        _ => "text/plain",
    }
}

fn send(status: u16, body: Value) -> Reply {
    Response::from_data(body.to_string().into_bytes())
        .with_status_code(status)
        .with_header(header("Content-Type", "application/json; charset=utf-8"))
}

fn redirect(location: &str, cookie: Option<String>) -> Reply {
    let mut reply = Response::from_data(Vec::new())
        .with_status_code(303)
        .with_header(header("Location", location));
    if let Some(cookie) = cookie {
        reply.add_header(header("Set-Cookie", &cookie));
    }
    reply
}

fn header(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).expect("valid header")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_routes_decode_the_id() {
        assert_eq!(
            project_route("/api/projects/my%20app/start"),
            Some(("my app".into(), "start"))
        );
        assert_eq!(
            project_route("/api/projects/app/logs"),
            Some(("app".into(), "logs"))
        );
        assert_eq!(project_route("/api/projects//start"), None);
        assert_eq!(project_route("/api/projects/a/b/start"), None);
        assert_eq!(project_route("/api/projects"), None);
    }

    #[test]
    fn every_public_file_exists() {
        for (_, file) in PUBLIC_FILES {
            assert!(
                Path::new("public").join(file).is_file(),
                "missing public/{file}"
            );
        }
    }
}
