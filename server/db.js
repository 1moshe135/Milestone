import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { config } from './config.js';

const SCHEMA_VERSION = 5;

// Palette keys shared with the frontend (public/js/app.js uses the same list
// and hash so colors match before a label is persisted).
export const TAG_COLORS = ['gray', 'red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'];

export function tagColorFor(name) {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return TAG_COLORS[h % TAG_COLORS.length];
}

// Auto-register unknown tag/category names with a stable default color.
export function ensureTags(db, names) {
  const ins = db.prepare('INSERT OR IGNORE INTO tags (name, color) VALUES (?, ?)');
  for (const n of names) ins.run(n, tagColorFor(n));
}

export function ensureCategories(db, names) {
  const ins = db.prepare('INSERT OR IGNORE INTO categories (name, color) VALUES (?, ?)');
  for (const n of names) ins.run(n, tagColorFor(n));
}

// Status keys are free-form (validated against the statuses table), so no
// CHECK constraint here. kind: 'open' statuses are user-manageable board
// columns; 'done'/'archived' are fixed anchors the UI logic relies on.
const PROJECTS_TABLE = `(
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  title      TEXT NOT NULL,
  category   TEXT NOT NULL DEFAULT 'General',
  status     TEXT NOT NULL DEFAULT 'idea',
  priority   INTEGER NOT NULL DEFAULT 1 CHECK (priority BETWEEN 0 AND 3),
  money      INTEGER NOT NULL DEFAULT 0 CHECK (money IN (0, 1)),
  tags       TEXT NOT NULL DEFAULT '[]',
  notes      TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`;

const TAGS_TABLE = `
  CREATE TABLE IF NOT EXISTS tags (
    name  TEXT PRIMARY KEY,
    color TEXT NOT NULL DEFAULT 'gray'
  );
`;

const CATEGORIES_TABLE = `
  CREATE TABLE IF NOT EXISTS categories (
    name  TEXT PRIMARY KEY,
    color TEXT NOT NULL DEFAULT 'gray'
  );
`;

const STATUSES_TABLE = `
  CREATE TABLE IF NOT EXISTS statuses (
    key      TEXT PRIMARY KEY,
    label    TEXT NOT NULL,
    color    TEXT NOT NULL DEFAULT 'gray',
    position INTEGER NOT NULL,
    kind     TEXT NOT NULL DEFAULT 'open' CHECK (kind IN ('open', 'done', 'archived'))
  );
`;

const DEFAULT_STATUSES = [
  ['idea', 'Idea', 'gray', 1, 'open'],
  ['planned', 'Planned', 'purple', 2, 'open'],
  ['in_progress', 'In progress', 'blue', 3, 'open'],
  ['on_hold', 'On hold', 'red', 4, 'open'],
  ['done', 'Done', 'green', 5, 'done'],
  ['archived', 'Archived', 'gray', 6, 'archived'],
];

function seedStatuses(db) {
  const ins = db.prepare('INSERT OR IGNORE INTO statuses (key, label, color, position, kind) VALUES (?, ?, ?, ?, ?)');
  for (const s of DEFAULT_STATUSES) ins.run(...s);
}

function seedTags(db) {
  const names = new Set();
  for (const row of db.prepare('SELECT tags FROM projects').all()) {
    for (const n of JSON.parse(row.tags)) names.add(n);
  }
  ensureTags(db, names);
}

function seedCategories(db) {
  const names = db.prepare('SELECT DISTINCT category FROM projects').all().map((r) => r.category);
  ensureCategories(db, names);
}

export function openDb() {
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const db = new Database(path.join(config.dataDir, 'milestone.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('synchronous = NORMAL');
  migrate(db);
  return db;
}

function migrate(db) {
  const version = db.pragma('user_version', { simple: true });
  if (version >= SCHEMA_VERSION) return;

  if (version === 0) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        user_agent TEXT NOT NULL DEFAULT '',
        ip         TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS projects ${PROJECTS_TABLE};

      CREATE TABLE IF NOT EXISTS tasks (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title      TEXT NOT NULL,
        done       INTEGER NOT NULL DEFAULT 0,
        position   INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id);
      CREATE INDEX IF NOT EXISTS idx_projects_status ON projects(status);
      ${TAGS_TABLE}
      ${CATEGORIES_TABLE}
      ${STATUSES_TABLE}
    `);
    seedStatuses(db);
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
    return;
  }

  if (version === 1) migrateV1toV2(db);
  if (version <= 2) {
    db.exec(TAGS_TABLE);
    seedTags(db);
  }
  if (version <= 3) {
    rebuildProjects(db); // drop the old status CHECK so custom statuses work
    db.exec(CATEGORIES_TABLE + STATUSES_TABLE);
    seedCategories(db);
    seedStatuses(db);
  }
  if (version <= 4) {
    // Manual table ordering; seed from the previous default (updated_at desc)
    // so nothing visibly moves.
    const has = db.prepare("SELECT 1 FROM pragma_table_info('projects') WHERE name = 'sort_order'").get();
    if (!has) db.exec("ALTER TABLE projects ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0");
    const upd = db.prepare('UPDATE projects SET sort_order = ? WHERE id = ?');
    db.prepare('SELECT id FROM projects ORDER BY updated_at DESC').all()
      .forEach((r, i) => upd.run(i + 1, r.id));
  }
  db.pragma(`user_version = ${SCHEMA_VERSION}`);
}

// v1 -> v2: "kind" enum becomes free-form "category", adds money flag.
function migrateV1toV2(db) {
  db.pragma('foreign_keys = OFF');
  db.transaction(() => {
    db.exec(`
      CREATE TABLE projects_v2 ${PROJECTS_TABLE};
      INSERT INTO projects_v2 (id, title, category, status, priority, money, tags, notes, created_at, updated_at)
        SELECT id, title,
               CASE kind WHEN 'build' THEN 'Build' WHEN 'do' THEN 'Do' ELSE 'Research' END,
               status, priority, 0, tags, notes, created_at, updated_at
        FROM projects;
      DROP TABLE projects;
      ALTER TABLE projects_v2 RENAME TO projects;
      CREATE INDEX IF NOT EXISTS idx_projects_status ON projects(status);
    `);
  })();
  db.pragma('foreign_keys = ON');
}

// Rebuild the projects table with the current definition (straight copy) —
// SQLite can't alter CHECK constraints in place.
function rebuildProjects(db) {
  db.pragma('foreign_keys = OFF');
  db.transaction(() => {
    db.exec(`
      CREATE TABLE projects_new ${PROJECTS_TABLE};
      INSERT INTO projects_new (id, title, category, status, priority, money, tags, notes, created_at, updated_at)
        SELECT id, title, category, status, priority, money, tags, notes, created_at, updated_at
        FROM projects;
      DROP TABLE projects;
      ALTER TABLE projects_new RENAME TO projects;
      CREATE INDEX IF NOT EXISTS idx_projects_status ON projects(status);
    `);
  })();
  db.pragma('foreign_keys = ON');
}

export function getSetting(db, key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}

export function setSetting(db, key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, value);
}
