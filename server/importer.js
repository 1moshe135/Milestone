// Shared import logic: Notion-style CSV and Milestone's own JSON export.
// Rows whose title already exists are skipped, so re-importing is safe.

import { ensureTags, ensureCategories, TAG_COLORS } from './db.js';

export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') inQuotes = false;
      else field += c;
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field); field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else {
      field += c;
    }
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

const STATUS_MAP = {
  'in progress': 'in_progress', 'in_progress': 'in_progress', 'doing': 'in_progress',
  'on-hold': 'on_hold', 'on hold': 'on_hold', 'onhold': 'on_hold', 'paused': 'on_hold',
  'upcoming': 'planned', 'planned': 'planned', 'todo': 'planned', 'not started': 'idea',
  'idea': 'idea', 'done': 'done', 'complete': 'done', 'archived': 'archived',
};
const yes = (v) => /^(yes|true|1|checked|v)$/i.test(String(v ?? '').trim());

// Statuses are user-manageable, so validate against the table; fall back to
// the first open status if the key is unknown.
function statusValidator(db) {
  const known = new Set(db.prepare('SELECT key FROM statuses').all().map((r) => r.key));
  const fallback = db.prepare("SELECT key FROM statuses WHERE kind = 'open' ORDER BY position LIMIT 1").get()?.key
    ?? db.prepare('SELECT key FROM statuses ORDER BY position LIMIT 1').get()?.key;
  return (key) => (known.has(key) ? key : fallback);
}

function importCategory(db, raw) {
  const category = String(raw ?? 'General').trim().slice(0, 60) || 'General';
  ensureCategories(db, [category]);
  return category;
}

function insertStatements(db) {
  const base = db.prepare(`
    INSERT INTO projects (title, category, status, priority, money, tags, notes, sort_order, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const nextOrder = db.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 AS m FROM projects');
  return {
    exists: db.prepare('SELECT 1 FROM projects WHERE title = ?'),
    // Imported projects append at the bottom.
    insert: { run: (...args) => base.run(...args.slice(0, 7), nextOrder.get().m, ...args.slice(7)) },
    insertTask: db.prepare(
      'INSERT INTO tasks (project_id, title, done, position, created_at) VALUES (?, ?, ?, ?, ?)'
    ),
  };
}

export function importCsv(db, text) {
  const rows = parseCsv(text);
  if (!rows.length) return { imported: 0, skipped: 0 };
  const headers = rows.shift().map((h) => h.trim().toLowerCase());
  const col = (names) => headers.findIndex((h) => names.includes(h));
  const iName = col(['name', 'title']);
  const iType = col(['type', 'category']);
  const iCheck = col(['checkbox', 'done']);
  const iStatus = col(['status']);
  const iDesc = col(['description', 'notes']);
  const iMoney = col(['money issue?', 'money issue', 'money']);
  const iTags = col(['tags']);
  if (iName === -1) throw new Error(`No Name column found. Headers: ${headers.join(', ')}`);

  const { exists, insert } = insertStatements(db);
  const validStatus = statusValidator(db);
  let imported = 0, skipped = 0;
  const now = Date.now();

  db.transaction(() => {
    for (const r of rows) {
      const title = (r[iName] || '').trim().slice(0, 300);
      if (!title) continue;
      if (exists.get(title)) { skipped++; continue; }

      let status = validStatus(STATUS_MAP[(r[iStatus] || '').trim().toLowerCase()] || 'idea');
      if (iCheck !== -1 && yes(r[iCheck])) status = validStatus('done');
      const tags = iTags === -1 ? [] : (r[iTags] || '')
        .split(/[,;]/).map((t) => t.trim().toLowerCase().slice(0, 40)).filter(Boolean);

      insert.run(
        title,
        importCategory(db, iType !== -1 ? r[iType] : 'General'),
        status,
        1,
        iMoney !== -1 && yes(r[iMoney]) ? 1 : 0,
        JSON.stringify([...new Set(tags)]),
        (iDesc !== -1 && r[iDesc]?.trim()) || '',
        now, now
      );
      ensureTags(db, tags);
      imported++;
    }
  })();

  return { imported, skipped };
}

export function importJson(db, data) {
  if (!data || !Array.isArray(data.projects)) throw new Error('JSON must contain a "projects" array');
  const { exists, insert, insertTask } = insertStatements(db);
  let imported = 0, skipped = 0;
  const now = Date.now();

  db.transaction(() => {
    // Restore label metadata first (exports include it).
    if (Array.isArray(data.tags)) {
      const upsert = db.prepare(
        'INSERT INTO tags (name, color) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET color = excluded.color'
      );
      for (const t of data.tags) {
        const name = String(t?.name ?? '').trim().toLowerCase().slice(0, 40);
        if (name && TAG_COLORS.includes(t.color)) upsert.run(name, t.color);
      }
    }
    if (Array.isArray(data.categories)) {
      const upsert = db.prepare(
        'INSERT INTO categories (name, color) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET color = excluded.color'
      );
      for (const c of data.categories) {
        const name = String(c?.name ?? '').trim().slice(0, 60);
        if (name && TAG_COLORS.includes(c.color)) upsert.run(name, c.color);
      }
    }
    if (Array.isArray(data.statuses)) {
      // Recolor/relabel existing keys; create unknown ones as open statuses.
      for (const s of data.statuses) {
        const key = String(s?.key ?? '').trim().slice(0, 40);
        const label = String(s?.label ?? key).trim().slice(0, 40);
        if (!key || !label || !TAG_COLORS.includes(s.color)) continue;
        const existing = db.prepare('SELECT kind FROM statuses WHERE key = ?').get(key);
        if (existing) {
          db.prepare('UPDATE statuses SET label = ?, color = ? WHERE key = ?').run(label, s.color, key);
        } else {
          const anchor = db.prepare("SELECT MIN(position) AS p FROM statuses WHERE kind != 'open'").get().p;
          db.prepare('UPDATE statuses SET position = position + 1 WHERE position >= ?').run(anchor);
          db.prepare("INSERT INTO statuses (key, label, color, position, kind) VALUES (?, ?, ?, ?, 'open')")
            .run(key, label, s.color, anchor);
        }
      }
    }

    const validStatus = statusValidator(db);
    for (const p of data.projects) {
      const title = String(p?.title ?? '').trim().slice(0, 300);
      if (!title) continue;
      if (exists.get(title)) { skipped++; continue; }

      const tags = (Array.isArray(p.tags) ? p.tags : [])
        .map((t) => String(t).trim().toLowerCase().slice(0, 40)).filter(Boolean);
      const info = insert.run(
        title,
        importCategory(db, p.category),
        validStatus(String(p.status ?? '')),
        Number.isInteger(p.priority) && p.priority >= 0 && p.priority <= 3 ? p.priority : 1,
        p.money ? 1 : 0,
        JSON.stringify([...new Set(tags)]),
        typeof p.notes === 'string' ? p.notes.slice(0, 100_000) : '',
        Number.isFinite(p.created_at) ? p.created_at : now,
        Number.isFinite(p.updated_at) ? p.updated_at : now
      );
      ensureTags(db, tags);

      if (Array.isArray(p.tasks)) {
        p.tasks.forEach((t, i) => {
          const taskTitle = String(t?.title ?? '').trim().slice(0, 300);
          if (taskTitle) insertTask.run(info.lastInsertRowid, taskTitle, t.done ? 1 : 0, i + 1, now);
        });
      }
      imported++;
    }
  })();

  return { imported, skipped };
}
