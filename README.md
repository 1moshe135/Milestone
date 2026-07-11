# Milestone

**Self-hosted, single-user project management** for the things you want to *build*, *do*, and *research*.

Node.js + SQLite. No build step, no framework, two runtime dependencies. Runs on a small home server, a VPS, or your laptop — and works just as well from your phone.

## Screenshots

<!-- TODO: add screenshots -->
<!-- ![Table view](docs/screenshots/table.png) -->
<!-- ![Kanban board](docs/screenshots/board.png) -->
<!-- ![Mobile](docs/screenshots/mobile.png) -->

## Highlights

- **Notion-style table** — colored type/status pills with popup pickers, done & money-issue checkboxes, and inline description editing
- **Minimal chrome** — no buttons to create things: type a name into the table's "+ New" row, or double-click / double-tap any empty space
- **Choose your columns** — menu → *Table columns…* toggles Type / Done / Status / Description / Money per device (phones start narrow)
- **Kanban board** with drag-and-drop between statuses
- **Manual ordering** — drag rows to arrange the table; finished projects collapse into a *Past* section behind a one-line toggle
- **Free-form types** (e.g. *yearly goals*, *For house*) with filter chips, plus statuses, priorities, tags, notes, and a money-issue flag
- **Label manager** — create / rename (with merging) / recolor / delete tags, types, and statuses; custom statuses become board columns
- **Per-project checklists** with progress bars
- **Full-text search** across titles, notes, types, tags, and checklist items
- **Obsidian vault mirror** — every project becomes a Markdown note with queryable frontmatter, plus an index note
- **Notion sync** — manual one-way push of all projects into a Notion database
- **Import/export** — Notion-style CSV import, full JSON export/restore, scriptable SQLite backups
- **Mobile-friendly** — one-row top bar (view-toggle icon, collapsible search, everything else in the menu), full-screen editor, touch-sized controls
- **RTL-friendly** (Hebrew titles and notes render correctly)

## Quick start (Docker / Portainer)

The repo deploys directly as a Portainer stack: **Stacks → Add stack → Repository**, paste the repo URL, and add a stack environment variable `MILESTONE_PASSWORD` (min 10 chars). Or without Portainer:

```bash
MILESTONE_PASSWORD='choose-a-long-one' docker compose up -d --build
```

Then open `http://<server>:3000`. If host port 3000 is already taken, add a `MILESTONE_PORT` stack variable (e.g. `3210`) to publish on a different one. The password is set on the **first** boot only — restarts and redeploys never reset it or log out sessions. Change it later with `docker exec -it milestone npm run set-password`. The SQLite database lives in the `milestone-data` named volume.

By default the stack sets `COOKIE_SECURE=false` so login works over plain http. Once you put an HTTPS reverse proxy in front (Caddy/nginx/Traefik — see [`deploy/`](deploy/)), set `COOKIE_SECURE=true` and stop publishing the port beyond the proxy.

## Quick start (local)

```bash
npm install
npm run set-password     # choose a password (min 10 chars)
npm run dev              # http://localhost:3000
```

## Configuration

Set via `.env`, compose environment, or the systemd unit — see [`.env.example`](.env.example).

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | Listen port |
| `HOST` | `127.0.0.1` | Bind address (`0.0.0.0` in the Docker image) |
| `DATA_DIR` | `./data` | SQLite database + backups location |
| `SESSION_DAYS` | `30` | Sliding session lifetime |
| `COOKIE_SECURE` | `true` | `false` only for plain-http use |
| `VAULT_DIR` | *(unset)* | Obsidian mirror folder — unset disables |
| `NOTION_TOKEN` | *(unset)* | Notion integration token — unset hides the sync button |
| `NOTION_PARENT_PAGE_ID` / `NOTION_DATABASE_ID` | *(unset)* | Where the Notion database is created / which one to use |

## Obsidian mirror

Set `VAULT_DIR` to a folder inside your vault (e.g. `~/Documents/Obsidian Vault/Milestone`). On startup and ~1.5 s after every change, Milestone writes:

- one note per project — frontmatter (`category`, `status`, `priority`, `money-issue`, `tags`, dates) works with Dataview/Bases queries; notes body + checklist as `- [ ]` items
- `Milestone Index.md` — a table of all projects with wikilinks

The mirror is **one-way**: Milestone is the source of truth and overwrites these notes (each carries a warning callout). Link *to* them from the rest of your vault freely; renames and deletions are handled via the `milestone-id` in each note. On a server, point `VAULT_DIR` at a synced copy of your vault (e.g. via Syncthing) — and if you use the systemd unit, add the path to its `ReadWritePaths`.

## Notion sync

A manual, one-way push (Milestone → Notion). It runs **only when you click** menu → *Sync to Notion*, so a mostly-offline server never makes background calls. Setup:

1. Create an internal integration at <https://www.notion.so/my-integrations> and copy its token.
2. In Notion, share the parent page with the integration (••• → Connections) and copy the page id from its URL (the 32 hex chars).
3. Set `NOTION_TOKEN` and `NOTION_PARENT_PAGE_ID` (or `NOTION_DATABASE_ID` to use an existing database). The first sync creates a *Milestone Projects* database with matching columns and remembers its id.

Each sync creates pages for new projects, updates existing ones, and archives pages for deleted ones. Edits made in Notion are **not** read back; network errors surface as a toast and change nothing locally.

## Import & export

- **Import** (menu → *Import CSV / JSON*): Notion-style CSV exports, or Milestone's own JSON exports (full restore including checklists and tag colors). Duplicate titles are skipped, so re-importing is safe. CLI variant: `node scripts/import-csv.js file.csv`.
- **Export**: one-click JSON from the menu.
- **Backups**: `npm run backup` writes a consistent SQLite snapshot to `data/backups/` (safe while running, keeps the last 30) — cron it, and copy the folder off the machine periodically.

## Security model

- Single-user password login; **scrypt** hashing (N=32768), timing-safe verification.
- Sessions are 256-bit random tokens in an `HttpOnly; Secure; SameSite=Lax; __Host-` cookie; only the token's SHA-256 is stored server-side. Sliding 30-day expiry; changing the password revokes all sessions.
- Login rate limiting: 8 attempts / 15 min per IP (real IP taken from the local reverse proxy only), plus a flat delay per attempt.
- CSRF: state-changing requests require a custom header (unsatisfiable cross-origin with CORS disabled) and an Origin check, on top of `SameSite=Lax`.
- Strict CSP (`default-src 'none'`, no inline scripts/styles), `frame-ancestors 'none'`, `nosniff`, no referrer leakage. All user content rendered via `textContent` — no HTML injection path.
- Parameterized queries throughout (better-sqlite3 prepared statements).
- Binds to `127.0.0.1` outside Docker — TLS and the public interface belong to the reverse proxy.
- Hardened systemd unit: dedicated user, `ProtectSystem=strict`, syscall filter, no capabilities.

## Bare-metal deploy (Ubuntu 22.04/24.04)

Prefer Docker? Use the [quick start](#quick-start-docker--portainer) above. Otherwise:

```bash
# 1. Node.js 22 LTS
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs build-essential

# 2. Install under /opt/milestone as a dedicated user
sudo useradd --system --home /opt/milestone --shell /usr/sbin/nologin milestone
sudo mkdir -p /opt/milestone
# copy the project there (rsync/git, excluding node_modules and data), then:
cd /opt/milestone
sudo npm ci --omit=dev
sudo chown -R root:milestone /opt/milestone
sudo -u milestone mkdir -p data && sudo chown -R milestone:milestone data
sudo -u milestone npm run set-password

# 3. Run as a service
sudo cp deploy/milestone.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now milestone

# 4. HTTPS reverse proxy — Caddy (automatic certificates):
sudo apt-get install -y caddy
# edit deploy/Caddyfile: replace milestone.example.com with your domain
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile && sudo systemctl reload caddy
# (nginx + certbot works too — see deploy/nginx.conf)

# 5. Firewall: only SSH and the proxy are exposed
sudo ufw allow OpenSSH && sudo ufw allow 80,443/tcp && sudo ufw enable
```

Automated backups:

```bash
sudo -u milestone crontab -e
# 03:30 daily
30 3 * * * cd /opt/milestone && /usr/bin/node scripts/backup.js
```

## Optional hardening

- Uncomment `basic_auth` in the Caddyfile for a second, independent login layer.
- Serve only over a VPN (WireGuard/Tailscale) and skip public exposure entirely.
- `fail2ban` watching the proxy access log adds IP banning at the network level.
- Keep the server patched: `sudo apt-get install unattended-upgrades`.

## License

[MIT](LICENSE)
