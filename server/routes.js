import express from 'express';
import { scheduleVaultSync } from './vault.js';
import { ensureTags, ensureCategories, TAG_COLORS } from './db.js';
import { importCsv, importJson } from './importer.js';
import { notionConfigured, syncToNotion } from './notion.js';
import {
  verifyPassword, getPasswordHash, setPassword,
  createSession, destroySession, destroyAllSessions,
  setSessionCookie, clearSessionCookie, requireAuth,
  loginRateLimited, recordLoginFailure, recordLoginSuccess,
} from './auth.js';

function cleanStatus(db, value) {
  if (typeof value !== 'string') throw new BadRequest('status must be a string');
  if (!db.prepare('SELECT 1 FROM statuses WHERE key = ?').get(value)) {
    throw new BadRequest(`unknown status: ${value}`);
  }
  return value;
}

// Stable machine key for a new status label.
function statusKey(db, label) {
  const base = label.toLowerCase().trim().replace(/[^\p{L}\p{N}]+/gu, '_')
    .replace(/^_+|_+$/g, '').slice(0, 30) || 'status';
  let key = base;
  for (let i = 2; db.prepare('SELECT 1 FROM statuses WHERE key = ?').get(key); i++) key = `${base}_${i}`;
  return key;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- validation ----------

class BadRequest extends Error {}

function cleanTitle(value, field = 'title') {
  if (typeof value !== 'string') throw new BadRequest(`${field} must be a string`);
  const s = value.trim();
  if (!s || s.length > 300) throw new BadRequest(`${field} must be 1-300 characters`);
  return s;
}

function cleanNotes(value) {
  if (typeof value !== 'string') throw new BadRequest('notes must be a string');
  if (value.length > 100_000) throw new BadRequest('notes too long');
  return value;
}

function cleanCategory(value) {
  if (typeof value !== 'string') throw new BadRequest('category must be a string');
  const s = value.trim();
  if (!s || s.length > 60) throw new BadRequest('category must be 1-60 characters');
  return s;
}

function cleanBool(value, field) {
  if (typeof value !== 'boolean') throw new BadRequest(`${field} must be a boolean`);
  return value;
}

function cleanEnum(value, allowed, field) {
  if (!allowed.includes(value)) throw new BadRequest(`${field} must be one of: ${allowed.join(', ')}`);
  return value;
}

function cleanPriority(value) {
  if (!Number.isInteger(value) || value < 0 || value > 3) throw new BadRequest('priority must be 0-3');
  return value;
}

function cleanTag(value) {
  if (typeof value !== 'string') throw new BadRequest('tag name must be a string');
  const t = value.trim().toLowerCase();
  if (!t || t.length > 40) throw new BadRequest('tag name must be 1-40 characters');
  return t;
}

function cleanTags(value) {
  if (!Array.isArray(value) || value.length > 30) throw new BadRequest('tags must be an array (max 30)');
  const tags = [];
  for (const raw of value) {
    if (typeof raw !== 'string') throw new BadRequest('tags must be strings');
    const t = raw.trim().toLowerCase().slice(0, 40);
    if (t && !tags.includes(t)) tags.push(t);
  }
  return tags;
}

// ---------- data helpers ----------

function projectWithTasks(db, id) {
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  if (!project) return null;
  project.tags = JSON.parse(project.tags);
  project.money = !!project.money;
  project.tasks = db
    .prepare('SELECT id, title, done, position, created_at FROM tasks WHERE project_id = ? ORDER BY position, id')
    .all(id)
    .map((t) => ({ ...t, done: !!t.done }));
  return project;
}

function allProjects(db) {
  const projects = db.prepare('SELECT * FROM projects ORDER BY sort_order, id').all();
  const tasks = db.prepare('SELECT id, project_id, title, done, position, created_at FROM tasks ORDER BY position, id').all();
  const byProject = new Map(projects.map((p) => [p.id, p]));
  for (const p of projects) {
    p.tags = JSON.parse(p.tags);
    p.money = !!p.money;
    p.tasks = [];
  }
  for (const t of tasks) {
    const p = byProject.get(t.project_id);
    if (p) p.tasks.push({ id: t.id, title: t.title, done: !!t.done, position: t.position, created_at: t.created_at });
  }
  return projects;
}

function touch(db, projectId) {
  db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(Date.now(), projectId);
}

function tagList(db) {
  const counts = new Map();
  for (const row of db.prepare('SELECT tags FROM projects').all()) {
    for (const n of JSON.parse(row.tags)) counts.set(n, (counts.get(n) || 0) + 1);
  }
  return db.prepare('SELECT name, color FROM tags ORDER BY name').all()
    .map((t) => ({ ...t, count: counts.get(t.name) || 0 }));
}

function categoryList(db) {
  const counts = new Map(
    db.prepare('SELECT category, COUNT(*) AS c FROM projects GROUP BY category').all()
      .map((r) => [r.category, r.c])
  );
  return db.prepare('SELECT name, color FROM categories ORDER BY name').all()
    .map((c) => ({ ...c, count: counts.get(c.name) || 0 }));
}

function statusList(db) {
  const counts = new Map(
    db.prepare('SELECT status, COUNT(*) AS c FROM projects GROUP BY status').all()
      .map((r) => [r.status, r.c])
  );
  return db.prepare('SELECT key, label, color, position, kind FROM statuses ORDER BY position').all()
    .map((s) => ({ ...s, count: counts.get(s.key) || 0 }));
}

function firstOpenStatus(db, excludeKey) {
  return db.prepare("SELECT key FROM statuses WHERE kind = 'open' AND key != ? ORDER BY position LIMIT 1")
    .get(excludeKey ?? '');
}

// Rewrite the tag arrays stored on projects: rename (with merge) or remove.
function rewriteProjectTags(db, name, replacement) {
  const update = db.prepare('UPDATE projects SET tags = ?, updated_at = ? WHERE id = ?');
  for (const row of db.prepare('SELECT id, tags FROM projects').all()) {
    const tags = JSON.parse(row.tags);
    if (!tags.includes(name)) continue;
    const next = tags.map((t) => (t === name ? replacement : t)).filter(Boolean);
    update.run(JSON.stringify([...new Set(next)]), Date.now(), row.id);
  }
}

// ---------- router ----------

export function createApi(db) {
  const api = express.Router();
  const auth = requireAuth(db);

  api.get('/health', (req, res) => res.json({ ok: true }));

  // --- auth ---

  api.post('/login', async (req, res) => {
    const hash = getPasswordHash(db);
    if (!hash) return res.status(503).json({ error: 'setup_required' });

    if (loginRateLimited(req.ip)) {
      return res.status(429).json({ error: 'too_many_attempts' });
    }
    await sleep(250); // flat cost per attempt, on top of scrypt

    const { password } = req.body ?? {};
    if (typeof password !== 'string' || !verifyPassword(password, hash)) {
      recordLoginFailure(req.ip);
      return res.status(401).json({ error: 'wrong_password' });
    }
    recordLoginSuccess(req.ip);
    setSessionCookie(res, createSession(db, req));
    res.json({ ok: true });
  });

  api.get('/me', (req, res) => {
    if (!getPasswordHash(db)) return res.status(503).json({ error: 'setup_required' });
    auth(req, res, () => res.json({ ok: true }));
  });

  api.post('/logout', auth, (req, res) => {
    destroySession(db, req.sessionToken);
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  api.post('/change-password', auth, async (req, res) => {
    await sleep(250);
    const { current, next } = req.body ?? {};
    if (typeof current !== 'string' || !verifyPassword(current, getPasswordHash(db))) {
      return res.status(401).json({ error: 'wrong_password' });
    }
    if (typeof next !== 'string' || next.length < 10) {
      return res.status(400).json({ error: 'password_too_short', message: 'New password must be at least 10 characters.' });
    }
    setPassword(db, next);
    destroyAllSessions(db); // log out every device, then re-establish this one
    setSessionCookie(res, createSession(db, req));
    res.json({ ok: true });
  });

  // --- everything below requires a session ---
  api.use(auth);

  // Mirror to the Obsidian vault after any successful data mutation.
  api.use((req, res, next) => {
    res.on('finish', () => {
      if (req.method !== 'GET' && req.method !== 'HEAD' && res.statusCode < 400) {
        scheduleVaultSync(db);
      }
    });
    next();
  });

  const fullState = () => ({
    projects: allProjects(db),
    tags: tagList(db),
    categories: categoryList(db),
    statuses: statusList(db),
  });

  api.get('/projects', (req, res) => {
    res.json(fullState());
  });

  api.post('/projects', (req, res) => {
    const b = req.body ?? {};
    const now = Date.now();
    const tags = cleanTags(b.tags ?? []);
    ensureTags(db, tags);
    const category = cleanCategory(b.category ?? 'General');
    ensureCategories(db, [category]);
    const top = db.prepare('SELECT COALESCE(MIN(sort_order), 1) - 1 AS m FROM projects').get().m;
    const info = db.prepare(`
      INSERT INTO projects (title, category, status, priority, money, tags, notes, sort_order, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      cleanTitle(b.title),
      category,
      cleanStatus(db, b.status ?? 'idea'),
      cleanPriority(b.priority ?? 1),
      cleanBool(b.money ?? false, 'money') ? 1 : 0,
      JSON.stringify(tags),
      cleanNotes(b.notes ?? ''),
      top, now, now
    );
    res.status(201).json({ project: projectWithTasks(db, info.lastInsertRowid) });
  });

  api.get('/projects/:id', (req, res) => {
    const project = projectWithTasks(db, req.params.id);
    if (!project) return res.status(404).json({ error: 'not_found' });
    res.json({ project });
  });

  api.patch('/projects/:id', (req, res) => {
    const existing = db.prepare('SELECT id FROM projects WHERE id = ?').get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'not_found' });

    const b = req.body ?? {};
    const sets = [];
    const values = [];
    if ('title' in b) { sets.push('title = ?'); values.push(cleanTitle(b.title)); }
    if ('category' in b) {
      const category = cleanCategory(b.category);
      ensureCategories(db, [category]);
      sets.push('category = ?');
      values.push(category);
    }
    if ('status' in b) { sets.push('status = ?'); values.push(cleanStatus(db, b.status)); }
    if ('priority' in b) { sets.push('priority = ?'); values.push(cleanPriority(b.priority)); }
    if ('money' in b) { sets.push('money = ?'); values.push(cleanBool(b.money, 'money') ? 1 : 0); }
    if ('tags' in b) {
      const tags = cleanTags(b.tags);
      ensureTags(db, tags);
      sets.push('tags = ?');
      values.push(JSON.stringify(tags));
    }
    if ('notes' in b) { sets.push('notes = ?'); values.push(cleanNotes(b.notes)); }
    if (sets.length) {
      sets.push('updated_at = ?');
      values.push(Date.now(), existing.id);
      db.prepare(`UPDATE projects SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    }
    res.json({ project: projectWithTasks(db, existing.id) });
  });

  // Manual ordering: client sends the full id list in the new order.
  api.post('/projects/reorder', (req, res) => {
    const ids = (req.body ?? {}).ids;
    if (!Array.isArray(ids) || ids.length > 10_000 || !ids.every(Number.isInteger)) {
      throw new BadRequest('ids must be an array of integers');
    }
    const upd = db.prepare('UPDATE projects SET sort_order = ? WHERE id = ?');
    db.transaction(() => ids.forEach((id, i) => upd.run(i + 1, id)))();
    res.json(fullState());
  });

  api.delete('/projects/:id', (req, res) => {
    const info = db.prepare('DELETE FROM projects WHERE id = ?').run(req.params.id);
    if (!info.changes) return res.status(404).json({ error: 'not_found' });
    res.json({ ok: true });
  });

  // --- tasks ---

  api.post('/projects/:id/tasks', (req, res) => {
    const project = db.prepare('SELECT id FROM projects WHERE id = ?').get(req.params.id);
    if (!project) return res.status(404).json({ error: 'not_found' });
    const title = cleanTitle((req.body ?? {}).title);
    const max = db.prepare('SELECT COALESCE(MAX(position), 0) AS m FROM tasks WHERE project_id = ?').get(project.id).m;
    db.prepare('INSERT INTO tasks (project_id, title, done, position, created_at) VALUES (?, ?, 0, ?, ?)')
      .run(project.id, title, max + 1, Date.now());
    touch(db, project.id);
    res.status(201).json({ project: projectWithTasks(db, project.id) });
  });

  api.patch('/tasks/:id', (req, res) => {
    const task = db.prepare('SELECT id, project_id FROM tasks WHERE id = ?').get(req.params.id);
    if (!task) return res.status(404).json({ error: 'not_found' });
    const b = req.body ?? {};
    if ('title' in b) db.prepare('UPDATE tasks SET title = ? WHERE id = ?').run(cleanTitle(b.title), task.id);
    if ('done' in b) {
      if (typeof b.done !== 'boolean') throw new BadRequest('done must be a boolean');
      db.prepare('UPDATE tasks SET done = ? WHERE id = ?').run(b.done ? 1 : 0, task.id);
    }
    touch(db, task.project_id);
    res.json({ project: projectWithTasks(db, task.project_id) });
  });

  api.delete('/tasks/:id', (req, res) => {
    const task = db.prepare('SELECT id, project_id FROM tasks WHERE id = ?').get(req.params.id);
    if (!task) return res.status(404).json({ error: 'not_found' });
    db.prepare('DELETE FROM tasks WHERE id = ?').run(task.id);
    touch(db, task.project_id);
    res.json({ project: projectWithTasks(db, task.project_id) });
  });

  // --- tags / categories / statuses ---
  // Label ops respond with the fresh full state since renames and deletes
  // ripple across projects.

  api.post('/tags', (req, res) => {
    const b = req.body ?? {};
    const name = cleanTag(b.name);
    const color = b.color === undefined ? null : cleanEnum(b.color, TAG_COLORS, 'color');
    if (color) {
      db.prepare('INSERT INTO tags (name, color) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET color = excluded.color')
        .run(name, color);
    } else {
      ensureTags(db, [name]);
    }
    res.status(201).json(fullState());
  });

  api.post('/tags/update', (req, res) => {
    const b = req.body ?? {};
    const name = cleanTag(b.name);
    const existing = db.prepare('SELECT name FROM tags WHERE name = ?').get(name);
    if (!existing) return res.status(404).json({ error: 'not_found' });

    if ('color' in b) {
      db.prepare('UPDATE tags SET color = ? WHERE name = ?')
        .run(cleanEnum(b.color, TAG_COLORS, 'color'), name);
    }
    if ('newName' in b) {
      const newName = cleanTag(b.newName);
      if (newName !== name) {
        db.transaction(() => {
          rewriteProjectTags(db, name, newName);
          const clash = db.prepare('SELECT 1 FROM tags WHERE name = ?').get(newName);
          if (clash) db.prepare('DELETE FROM tags WHERE name = ?').run(name); // merge
          else db.prepare('UPDATE tags SET name = ? WHERE name = ?').run(newName, name);
        })();
      }
    }
    res.json(fullState());
  });

  api.post('/tags/delete', (req, res) => {
    const name = cleanTag((req.body ?? {}).name);
    db.transaction(() => {
      rewriteProjectTags(db, name, null);
      db.prepare('DELETE FROM tags WHERE name = ?').run(name);
    })();
    res.json(fullState());
  });

  // --- categories (project "Type") ---

  api.post('/categories', (req, res) => {
    const b = req.body ?? {};
    const name = cleanCategory(b.name);
    const color = b.color === undefined ? null : cleanEnum(b.color, TAG_COLORS, 'color');
    if (color) {
      db.prepare('INSERT INTO categories (name, color) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET color = excluded.color')
        .run(name, color);
    } else {
      ensureCategories(db, [name]);
    }
    res.status(201).json(fullState());
  });

  api.post('/categories/update', (req, res) => {
    const b = req.body ?? {};
    const name = cleanCategory(b.name);
    if (!db.prepare('SELECT 1 FROM categories WHERE name = ?').get(name)) {
      return res.status(404).json({ error: 'not_found' });
    }
    if ('color' in b) {
      db.prepare('UPDATE categories SET color = ? WHERE name = ?')
        .run(cleanEnum(b.color, TAG_COLORS, 'color'), name);
    }
    if ('newName' in b) {
      const newName = cleanCategory(b.newName);
      if (newName !== name) {
        db.transaction(() => {
          db.prepare('UPDATE projects SET category = ?, updated_at = ? WHERE category = ?')
            .run(newName, Date.now(), name);
          const clash = db.prepare('SELECT 1 FROM categories WHERE name = ?').get(newName);
          if (clash) db.prepare('DELETE FROM categories WHERE name = ?').run(name); // merge
          else db.prepare('UPDATE categories SET name = ? WHERE name = ?').run(newName, name);
        })();
      }
    }
    res.json(fullState());
  });

  api.post('/categories/delete', (req, res) => {
    const name = cleanCategory((req.body ?? {}).name);
    db.transaction(() => {
      ensureCategories(db, ['General']);
      db.prepare('UPDATE projects SET category = ?, updated_at = ? WHERE category = ?')
        .run('General', Date.now(), name);
      if (name !== 'General') db.prepare('DELETE FROM categories WHERE name = ?').run(name);
    })();
    res.json(fullState());
  });

  // --- statuses ---
  // 'open' statuses are fully manageable; 'done'/'archived' are anchors the
  // board and Done-checkbox logic rely on — rename/recolor only.

  api.post('/statuses', (req, res) => {
    const b = req.body ?? {};
    const label = cleanTitle(b.label, 'label');
    const color = b.color === undefined ? 'gray' : cleanEnum(b.color, TAG_COLORS, 'color');
    db.transaction(() => {
      // New open statuses slot in just before the done/archived anchors.
      const anchor = db.prepare("SELECT MIN(position) AS p FROM statuses WHERE kind != 'open'").get().p;
      db.prepare('UPDATE statuses SET position = position + 1 WHERE position >= ?').run(anchor);
      db.prepare("INSERT INTO statuses (key, label, color, position, kind) VALUES (?, ?, ?, ?, 'open')")
        .run(statusKey(db, label), label.slice(0, 40), color, anchor);
    })();
    res.status(201).json(fullState());
  });

  api.post('/statuses/update', (req, res) => {
    const b = req.body ?? {};
    const status = db.prepare('SELECT * FROM statuses WHERE key = ?').get(String(b.key ?? ''));
    if (!status) return res.status(404).json({ error: 'not_found' });

    if ('label' in b) {
      db.prepare('UPDATE statuses SET label = ? WHERE key = ?')
        .run(cleanTitle(b.label, 'label').slice(0, 40), status.key);
    }
    if ('color' in b) {
      db.prepare('UPDATE statuses SET color = ? WHERE key = ?')
        .run(cleanEnum(b.color, TAG_COLORS, 'color'), status.key);
    }
    if ('move' in b) {
      if (status.kind !== 'open') throw new BadRequest('only open statuses can be reordered');
      const dir = cleanEnum(b.move, ['up', 'down'], 'move');
      const neighbor = db.prepare(`
        SELECT key, position FROM statuses
        WHERE kind = 'open' AND position ${dir === 'up' ? '<' : '>'} ?
        ORDER BY position ${dir === 'up' ? 'DESC' : 'ASC'} LIMIT 1
      `).get(status.position);
      if (neighbor) {
        db.transaction(() => {
          db.prepare('UPDATE statuses SET position = ? WHERE key = ?').run(status.position, neighbor.key);
          db.prepare('UPDATE statuses SET position = ? WHERE key = ?').run(neighbor.position, status.key);
        })();
      }
    }
    res.json(fullState());
  });

  api.post('/statuses/delete', (req, res) => {
    const status = db.prepare('SELECT * FROM statuses WHERE key = ?').get(String((req.body ?? {}).key ?? ''));
    if (!status) return res.status(404).json({ error: 'not_found' });
    if (status.kind !== 'open') throw new BadRequest('Done and Archived cannot be deleted');
    const fallback = firstOpenStatus(db, status.key);
    if (!fallback) throw new BadRequest('cannot delete the last open status');
    db.transaction(() => {
      db.prepare('UPDATE projects SET status = ?, updated_at = ? WHERE status = ?')
        .run(fallback.key, Date.now(), status.key);
      db.prepare('DELETE FROM statuses WHERE key = ?').run(status.key);
    })();
    res.json(fullState());
  });

  // --- import (CSV from Notion-style exports, or Milestone JSON exports) ---

  api.post('/import', (req, res) => {
    const b = req.body ?? {};
    if (typeof b.data !== 'string' || !b.data.trim()) throw new BadRequest('data must be a non-empty string');
    const format = cleanEnum(b.format, ['csv', 'json'], 'format');
    let result;
    try {
      result = format === 'json'
        ? importJson(db, JSON.parse(b.data))
        : importCsv(db, b.data);
    } catch (err) {
      throw new BadRequest(`import failed: ${err.message}`);
    }
    res.json({ ...result, ...fullState() });
  });

  // --- Notion (manual one-way push) ---

  api.get('/notion/status', (req, res) => {
    res.json({ configured: notionConfigured(db) });
  });

  api.post('/notion/sync', async (req, res) => {
    if (!notionConfigured(db)) return res.status(400).json({ error: 'not_configured' });
    try {
      const result = await syncToNotion(db);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(502).json({ error: 'notion_failed', message: err.message });
    }
  });

  // --- export (backup from the browser) ---

  api.get('/export', (req, res) => {
    res.set('Content-Disposition', `attachment; filename="milestone-export-${new Date().toISOString().slice(0, 10)}.json"`);
    res.json({ exported_at: new Date().toISOString(), ...fullState() });
  });

  api.use((req, res) => res.status(404).json({ error: 'not_found' }));

  // Central error handler: validation errors are 400s, the rest are logged 500s.
  api.use((err, req, res, next) => {
    if (err instanceof BadRequest) return res.status(400).json({ error: 'bad_request', message: err.message });
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'bad_json' });
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'payload_too_large' });
    console.error(err);
    res.status(500).json({ error: 'internal' });
  });

  return api;
}
