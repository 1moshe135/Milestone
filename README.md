# Milestone

Self-hosted, single-user project management for the things you want to **build**, **do**, and **research**. Node.js + SQLite, zero build step, two runtime dependencies — designed to run on a small Ubuntu server behind HTTPS, or just on your laptop.

## Screenshots

<!-- TODO: add screenshots -->
<!-- ![Table view](docs/screenshots/table.png) -->
<!-- ![Kanban board](docs/screenshots/board.png) -->

## Features

- **Notion-style table view** (default): colored type/status pills with popup pickers, done & money-issue checkboxes, inline description editing, and a type-a-name "+ New" row
- **Manual ordering**: drag rows by the ⠿ handle to arrange the table; new projects land on top. Marking a project done (or archiving it) moves it into a collapsed **Past** section at the bottom, behind a one-line toggle
- Free-form project types (e.g. *yearly goals*, *For house*, *POWER_BUILDING*) with per-type filter chips, plus status (*Idea / Planned / In progress / On hold / Done / Archived*), priority, tags, notes, and a money-issue flag
- **Manageable labels** (menu → *Manage labels*, Notion-style): tags, types, and statuses each get create / rename (merging when the target exists) / recolor from a 9-color palette / delete, with changes propagating to all projects. Custom statuses become board columns and can be reordered; *Done* and *Archived* are fixed anchors (rename/recolor only) so the Done checkbox and archiving keep working. Tags also have a search-or-create picker in the project editor
- Kanban board with drag-and-drop between statuses
- Per-project checklists with progress bars
- **Obsidian vault mirror**: every project becomes a Markdown note with queryable frontmatter, plus an auto-generated index table — see below
- **Sync to Notion** (menu → *Sync to Notion*): a manual, one-way push (button, never automatic — safe on offline/intermittent networks) that mirrors every project to a Notion database. See below.
- **Import from the app** (menu → *Import CSV / JSON*): Notion-style CSV exports or Milestone's own JSON exports (full restore incl. checklists and tag colors); duplicate titles are skipped so re-importing is safe. Same CSV import from the CLI: `node scripts/import-csv.js file.csv`
- Full-text search across titles, notes, types, tags, and checklist items
- One-click JSON export; scriptable SQLite backups
- RTL-friendly (Hebrew titles/notes render correctly); dark/light theme

## Obsidian mirror

Set `VAULT_DIR` to a folder inside your vault (e.g. `~/Documents/Obsidian Vault/Milestone`). On startup and ~1.5 s after every change, Milestone writes:

- one note per project — frontmatter (`category`, `status`, `priority`, `money-issue`, `tags`, dates) works with Dataview/Bases queries; notes body + checklist as `- [ ]` items
- `Milestone Index.md` — a table of all projects with wikilinks

The mirror is **one-way**: Milestone is the source of truth and overwrites these notes (each carries a warning callout). Link *to* them from the rest of your vault freely; renames and deletions are handled via the `milestone-id` in each note. On the server, point `VAULT_DIR` at a Syncthing-synced copy of your vault and add the path to `ReadWritePaths` in the systemd unit.

## Security model

- Single-user password login. Passwords hashed with **scrypt** (N=32768); verification is timing-safe.
- Sessions are 256-bit random tokens in an `HttpOnly; Secure; SameSite=Lax; __Host-` cookie; only the SHA-256 of the token is stored server-side. 30-day sliding expiry. Changing the password revokes all sessions.
- Login rate limiting: 8 attempts / 15 min per IP (real IP taken from the local reverse proxy only), plus a flat delay per attempt.
- CSRF: state-changing requests require a custom header (never satisfiable cross-origin without CORS, which is disabled) and an Origin check, on top of `SameSite=Lax`.
- Strict CSP (`default-src 'none'`, no inline scripts/styles), `frame-ancestors 'none'`, `nosniff`, no referrer leakage. All user content is rendered via `textContent` — no HTML injection path.
- All queries are parameterized (better-sqlite3 prepared statements).
- App binds to `127.0.0.1` — TLS and the public interface belong to the reverse proxy.
- Hardened systemd unit: dedicated user, `ProtectSystem=strict`, syscall filter, no capabilities.

## Notion sync

A manual, one-way push (Milestone → Notion). It runs **only when you click** menu → *Sync to Notion*, so a mostly-offline server never makes background calls or piles up failed requests. The button is hidden until Notion is configured.

Setup:
1. Create an internal integration at <https://www.notion.so/my-integrations> and copy its token.
2. In Notion, open the page you want the database to live under, and share it with the integration (••• → Connections). Copy the page id from its URL (the 32 hex chars).
3. Set `NOTION_TOKEN` and `NOTION_PARENT_PAGE_ID` (or `NOTION_DATABASE_ID` if you already have a database). On the first sync a *Milestone Projects* database is created with matching columns — Name, Type, Status, Tags, Money?, Priority, Description — and its id is remembered.

Each sync creates pages for new projects, updates existing ones (tracked by an internal id map), and archives pages for projects you've deleted. It's one-way: edits made in Notion are **not** read back. Any network error is reported in a toast and changes nothing locally.

## Local development

```bash
npm install
npm run set-password     # choose a password (min 10 chars)
npm run dev              # http://localhost:3000 (cookies non-Secure for plain http)
```

## Deploy with Docker / Portainer

The repo ships a `Dockerfile` and `docker-compose.yml`, so it deploys straight from git as a Portainer stack:

1. In Portainer: **Stacks → Add stack → Repository**, paste the repo URL (compose path: `docker-compose.yml`).
2. Add a stack environment variable `MILESTONE_PASSWORD` (min 10 chars). It sets the login password on the **first** boot only — restarts and redeploys never reset it or log out sessions. To change it later: `docker exec -it milestone npm run set-password`.
3. Deploy. The app is on port 3000; the SQLite database lives in the `milestone-data` named volume.

Or without Portainer: `MILESTONE_PASSWORD='...' docker compose up -d --build`.

By default the stack sets `COOKIE_SECURE=false` so you can log in over plain http (e.g. `http://server-ip:3000`). Once you put an HTTPS reverse proxy in front (Caddy/nginx/Traefik/NPM — see `deploy/`), set `COOKIE_SECURE=true` and stop publishing the port beyond the proxy. Backups: `docker exec milestone npm run backup` writes snapshots into the data volume; the JSON export in the app menu works too. The optional Obsidian mirror needs the vault folder bind-mounted into the container with `VAULT_DIR` pointing at it; the Notion sync just needs the `NOTION_*` variables.

## Deploy on Ubuntu (22.04/24.04)

### 1. Install Node.js 22 LTS

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs build-essential
```

### 2. Install the app

```bash
sudo useradd --system --home /opt/milestone --shell /usr/sbin/nologin milestone
sudo mkdir -p /opt/milestone
# copy the project there (from your machine):
#   rsync -a --exclude node_modules --exclude data ./ server:/tmp/milestone/ 
#   sudo rsync -a /tmp/milestone/ /opt/milestone/
cd /opt/milestone
sudo -u milestone mkdir -p data
sudo npm ci --omit=dev
sudo chown -R root:milestone /opt/milestone
sudo chown -R milestone:milestone /opt/milestone/data
sudo -u milestone npm run set-password
```

### 3. Run as a service

```bash
sudo cp deploy/milestone.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now milestone
systemctl status milestone
```

### 4. HTTPS reverse proxy

**Caddy (recommended — automatic certificates):**

```bash
sudo apt-get install -y caddy
# edit deploy/Caddyfile: replace milestone.example.com with your domain
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

nginx + certbot works too — see `deploy/nginx.conf`.

### 5. Firewall

```bash
sudo ufw allow OpenSSH
sudo ufw allow 80,443/tcp
sudo ufw enable
```

The app port (3000) stays unreachable from outside; only Caddy/nginx are exposed.

## Backups

`npm run backup` writes a consistent snapshot to `data/backups/` (safe while running, keeps the last 30). Automate it:

```bash
sudo -u milestone crontab -e
# 03:30 daily
30 3 * * * cd /opt/milestone && /usr/bin/node scripts/backup.js
```

Copy `data/backups/` somewhere off the machine periodically. You can also export JSON from the app menu.

## Optional hardening for the paranoid

- Uncomment `basic_auth` in the Caddyfile for a second, independent login layer.
- Restrict access by IP in the proxy, or serve only over a VPN (WireGuard/Tailscale) and skip public exposure entirely — with Tailscale you don't even need a public domain.
- `fail2ban` watching the Caddy/nginx access log adds IP banning at the network level.
- Keep the server patched: `sudo apt-get install unattended-upgrades`.

## Configuration

Environment variables (see `.env.example`): `PORT`, `HOST`, `DATA_DIR`, `SESSION_DAYS`, `COOKIE_SECURE`, and the optional `VAULT_DIR` / `NOTION_*` integrations. In production they're set in the systemd unit.

## License

[MIT](LICENSE)
