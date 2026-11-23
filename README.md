# project-hub-rs

The Rust version of [project-hub](https://github.com/nvmchris/project-hub),
which stays as the Node.js fallback.


A password-gated web launcher for your localhost projects. Open it from any of
your devices, sign in with one password, and start, stop and use each project
(like the Morse Trainer) from a simple dashboard. Designed to sit behind a
private network such as [Tailscale](https://tailscale.com), so you reach it by
one stable IP from anywhere without exposing anything to the open internet.

Owner: nvmchris

```
Your phone / laptop ──(Tailscale)──► this PC ──► Project Hub (:8077)
                                                   ├─ Start ─► Morse Trainer (:8100)
                                                   └─ Start ─► …other projects
```

One small Rust binary: no runtime to install or keep updated on the machine
it runs on.

## How it works

- **Project Hub** is one small Rust server (default port `8077`) that serves a
  login page and a dashboard.
- Click **Start** on a project and the dashboard waits until it is ready, then
  takes you straight to it. Use the browser's Back button to return. If the
  project crashes or doesn't answer within 30 seconds, its last output appears
  on the card instead.
- **Shut down** (top right) asks for confirmation, stops every running
  project and powers off the PC with `systemctl poweroff`. To use the hub
  again, switch the PC on; the hub starts by itself (see systemd below).
  Most desktops let the logged-in user's service do this without a password;
  check with
  `systemd-run --user --wait --pipe -q busctl call org.freedesktop.login1 /org/freedesktop/login1 org.freedesktop.login1.Manager CanPowerOff`
  (it should print `s "yes"`).
- Each registered project is started as a child process on its own port and
  bound to all network interfaces, so it is reachable over your tailnet.
- The **password** gates the launcher (who may start/stop things). The
  **network** (Tailscale/LAN) is the boundary that keeps strangers out — the
  launcher is not meant to face the open internet on its own.

## Install

Needs Linux and a Rust toolchain (`rustup` or your distribution's `rust`
package) to build.

```bash
cd ~/code/project-hub
cargo build --release
./target/release/project-hub set-password
```

Always run the binary from the project folder: it reads `hub.config.json`,
`projects.json` and `public/` from there and keeps `.state/` there.

`set-password` asks for a launcher password and writes `hub.config.json`
(git-ignored; holds the scrypt password hash and a session secret).

## Register your projects

Edit `projects.json` (git-ignored; see `projects.example.json` for the shape).
Each entry:

```json
{
  "id": "morse-trainer",
  "name": "Morse Trainer",
  "description": "Learn and practise Morse code in the browser.",
  "icon": "📡",
  "cwd": "/home/nvmchris/code/morse-trainer",
  "command": "npm",
  "args": ["start"],
  "port": 8100,
  "env": {}
}
```

- `icon` — optional. An emoji (or a short bit of text) shown on the project's
  card. Leave it out and the card shows the project's initials on a coloured
  tile instead.
- `cwd` — the project's folder.
- `command` / `args` — how to start it (e.g. `npm start`, or `python`,
  `["-m", "flask", "run"]`).
- `port` — the port the launcher assigns. It is passed to the child as the
  `PORT` environment variable, and `HOST=0.0.0.0` is set too. The project must
  honour `PORT` (most dev servers do).
- `viewOnly` — optional. `true` for an app that runs on its own (e.g. as a
  systemd service): the card only offers **Open**, without Start or Stop, and
  the API refuses to start or stop it. `cwd`, `command` and `args` are then not
  needed.
- `autostart` — optional. `true` starts the app whenever the hub starts (after
  apps that are still running have been picked up again). Apps that already
  run are left alone, starts are spaced one second apart, each is logged
  (`Autostart: ...`), and a failure is logged without stopping the hub.
  Ignored for `viewOnly` projects.
- `links` — optional. Extra links on the card, e.g.
  `[{"label": "Wake page", "url": "https://homepi.example.ts.net/music"}]`.
  Only `http(s)` URLs.
- Give every project a **different** port, and a port different from the hub's.

## Run

```bash
./target/release/project-hub
```

Then open `http://<this-pc>:8077` — on the same machine that's
`http://localhost:8077`; from another device use the PC's LAN or Tailscale IP.

## Reach it from anywhere with Tailscale

1. Install Tailscale on this PC and on your phone/laptop, signed into the same
   account.
2. On this PC: `sudo tailscale up`. Note its tailnet IP (`tailscale ip -4`) or
   MagicDNS name.
3. From any of your devices, open `http://<tailnet-ip>:8077`, sign in, start a
   project, and click **Open**.

Tailscale encrypts all traffic (WireGuard), so plain HTTP over the tailnet is
fine — no TLS certificates to manage.

## Install it as an Android app

Chrome on Android can install the hub as an app (icon in the app drawer,
opens full screen, offline screen when your PC can't be reached). Chrome only
does this for HTTPS addresses, so first give the hub one through Tailscale:

1. In the Tailscale admin console, open **DNS** and make sure **MagicDNS** and
   **HTTPS Certificates** are both enabled.
2. On this PC, publish the hub on your tailnet over HTTPS. The setting
   persists across reboots:

   ```bash
   sudo tailscale serve --bg 8077
   ```

   `tailscale serve status` shows the address, e.g.
   `https://alpha.<your-tailnet>.ts.net`. The first visit can take a few
   seconds while Tailscale fetches the certificate.
3. On the phone (with Tailscale on), open that address in **Chrome**, sign in,
   then tap **⋮ → Install app** (or **Add to Home screen → Install**).

Projects themselves still open over plain HTTP on their own ports
(`http://alpha.<your-tailnet>.ts.net:8100`, …); the hub's **Open** links take
care of that. The plain `http://<tailnet-ip>:8077` address keeps working as a
normal web page.

The app icons are rendered from `public/icons/*.svg`; after editing those,
run `scripts/make-icons.sh` (needs `rsvg-convert`).

## Run it on boot (optional, systemd)

Create `~/.config/systemd/user/project-hub.service`:

```ini
[Unit]
Description=Project Hub launcher
After=network-online.target

[Service]
WorkingDirectory=%h/code/project-hub
ExecStart=%h/code/project-hub/target/release/project-hub
Restart=on-failure
# Restarting the hub must not kill the apps it started (see below).
KillMode=process

[Install]
WantedBy=default.target
```

```bash
systemctl --user enable --now project-hub
loginctl enable-linger "$USER"   # keep it running when logged out
```

Apps keep running when the hub stops or restarts (`systemctl --user restart
project-hub`, e.g. after editing `projects.json`). The hub records them in
`.state/running.json` and picks them up again on the next start, so they can
still be stopped from the dashboard. App output goes to `.state/logs/<id>.log`.
Pressing Ctrl+C on a hub started in a terminal still stops all apps.

## Test

```bash
cargo test
```

The process tests start a small `python3 -m http.server` as a stand-in app.

## Update

```bash
git pull
cargo build --release
systemctl --user restart project-hub   # running apps keep running
```

Switching from the Node.js version (nvmchris/project-hub): copy `hub.config.json`, `projects.json` and
`.state/` into this folder; they work as they are. Build once, then change `ExecStart` in the
systemd unit to the binary (see above) and run `systemctl --user daemon-reload`.

## Security notes

- The launcher trusts your private network. Do not port-forward `8077` to the
  open internet; use Tailscale (or a VPN/reverse proxy with TLS) instead.
- `hub.config.json` and `projects.json` are git-ignored on purpose — they hold
  the password hash and local paths.
- Anyone signed in to the hub can power off the PC.
- Started projects have no password of their own; anyone on your tailnet can
  reach their ports directly. On a personal tailnet that is only your devices.
