# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- The server is now a single Rust binary instead of a Node.js script
  (`project-hub`, `project-hub set-password`). API, frontend, config files,
  password hashes, sessions and `.state/` are unchanged, so an existing setup
  keeps working; only the systemd `ExecStart` line changes.

### Fixed

- Restarting the hub no longer stops the apps it launched: app output goes to
  `.state/logs/`, running apps are re-adopted from `.state/running.json`, and
  the systemd unit uses `KillMode=process`.

### Added

- `autostart: true` per project starts it when the hub starts; `links` adds extra
  links to the project's card.
- Initial Project Hub launcher: password-gated web dashboard that starts,
  stops and monitors registered localhost projects.
- Apps already running on their port without the hub (e.g. a systemd service)
  show as running with an Open button; Stop is disabled for them.
- Optional `viewOnly` project field: the card only offers Open, and the API
  refuses to start or stop the project.
- Zero-dependency Node HTTP server with scrypt password hashing and signed
  session cookies.
- `projects.json` registry and `npm run set-password` first-run setup.
- Morse Trainer registered as the first example project.
- Starting a project now opens it automatically once it accepts connections;
  if it crashes or doesn't answer within 30 seconds, its last output shows on
  the card.
- Optional `icon` per project in `projects.json` (an emoji), with a coloured
  initials tile as the fallback.
- Installable as an Android app from Chrome: web app manifest, app icons
  (including a maskable one) and a service worker that shows a "can't reach
  your PC" screen when the hub is offline.
- README guide for serving the hub over HTTPS with `tailscale serve`.
- **Shut down** button on the dashboard: after a confirmation it stops all
  projects and powers off the PC, so you can switch it off from your phone.

### Changed

- Redesigned dashboard and login page: icon tiles, status pills, button icons,
  a light theme that follows the system setting, and better phone layout.

### Fixed

- Project **Open** links now always use HTTP, so they keep working when the
  hub itself is opened over HTTPS.
