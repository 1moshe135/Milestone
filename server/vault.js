// One-way mirror of all projects into an Obsidian vault folder (VAULT_DIR):
// one Markdown note per project with Dataview/Bases-queryable frontmatter,
// plus an auto-generated index note with a table of everything.
// Milestone stays the source of truth — notes are overwritten on every sync.

import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

const INDEX_NOTE = 'Milestone Index.md';

function loadProjects(db) {
  const projects = db.prepare('SELECT * FROM projects ORDER BY sort_order, id').all();
  const tasks = db.prepare('SELECT project_id, title, done FROM tasks ORDER BY position, id').all();
  const statuses = new Map(
    db.prepare('SELECT key, label, kind FROM statuses').all().map((s) => [s.key, s])
  );
  for (const p of projects) {
    p.tags = JSON.parse(p.tags);
    p.tasks = tasks.filter((t) => t.project_id === p.id);
    const s = statuses.get(p.status);
    p.statusLabel = s?.label ?? p.status;
    p.isDone = s?.kind === 'done';
  }
  return projects;
}

// Obsidian-safe file name: no path or wikilink-breaking characters.
function noteName(project) {
  const safe = project.title
    .replace(/[\\/:*?"<>|#^[\]{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
    .replace(/\.+$/, '');
  return safe || `Untitled ${project.id}`;
}

const yamlStr = (s) => JSON.stringify(String(s));
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

function renderNote(p) {
  const lines = [
    '---',
    `milestone-id: ${p.id}`,
    `category: ${yamlStr(p.category)}`,
    `status: ${yamlStr(p.statusLabel)}`,
    `priority: ${p.priority}`,
    `money-issue: ${p.money ? 'true' : 'false'}`,
    `tags: [${p.tags.map(yamlStr).join(', ')}]`,
    `created: ${day(p.created_at)}`,
    `updated: ${day(p.updated_at)}`,
    '---',
    '',
    '> [!info]- Managed by Milestone',
    '> This note is generated automatically — edits here will be overwritten.',
    '',
  ];
  if (p.notes.trim()) lines.push(p.notes.trim(), '');
  if (p.tasks.length) {
    lines.push('## Checklist', '');
    for (const t of p.tasks) lines.push(`- [${t.done ? 'x' : ' '}] ${t.title}`);
    lines.push('');
  }
  return lines.join('\n');
}

function renderIndex(projects) {
  const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
  const lines = [
    '---',
    'tags: [milestone]',
    `updated: ${day(Date.now())}`,
    '---',
    '',
    '> [!info]- Managed by Milestone',
    '> This note is generated automatically — edits here will be overwritten.',
    '',
    '| Name | Type | Done | Status | Description | Money issue? |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const p of projects) {
    const doneTasks = p.tasks.filter((t) => t.done).length;
    const progress = p.tasks.length ? ` (${doneTasks}/${p.tasks.length})` : '';
    lines.push([
      '',
      `[[${noteName(p)}]]`,
      cell(p.category),
      p.isDone ? '✅' : '⬜',
      cell(p.statusLabel) + progress,
      cell(p.notes.slice(0, 80)) + (p.notes.length > 80 ? '…' : ''),
      p.money ? 'Yes' : 'No',
      '',
    ].join(' | ').trim());
  }
  lines.push('');
  return lines.join('\n');
}

// Write only when content changed, to keep vault sync tools (and Obsidian's
// file watcher) quiet.
function writeIfChanged(file, content) {
  try {
    if (fs.readFileSync(file, 'utf8') === content) return;
  } catch { /* new file */ }
  fs.writeFileSync(file, content);
}

export function syncVault(db) {
  if (!config.vaultDir) return;
  try {
    fs.mkdirSync(config.vaultDir, { recursive: true });
    const projects = loadProjects(db);

    // Existing notes by milestone-id, to catch renames and deletions.
    const existing = new Map(); // id -> filename
    for (const f of fs.readdirSync(config.vaultDir)) {
      if (!f.endsWith('.md') || f === INDEX_NOTE) continue;
      try {
        const head = fs.readFileSync(path.join(config.vaultDir, f), 'utf8').slice(0, 300);
        const m = head.match(/^milestone-id:\s*(\d+)\s*$/m);
        if (m) existing.set(Number(m[1]), f);
      } catch { /* unreadable file — leave it alone */ }
    }

    const wanted = new Set([INDEX_NOTE]);
    for (const p of projects) {
      let file = `${noteName(p)}.md`;
      if (wanted.has(file)) file = `${noteName(p)} ${p.id}.md`; // title collision
      wanted.add(file);
      const old = existing.get(p.id);
      if (old && old !== file) fs.rmSync(path.join(config.vaultDir, old), { force: true });
      writeIfChanged(path.join(config.vaultDir, file), renderNote(p));
    }

    // Remove notes for deleted projects (only files Milestone itself created).
    for (const [id, f] of existing) {
      if (!projects.some((p) => p.id === id) && !wanted.has(f)) {
        fs.rmSync(path.join(config.vaultDir, f), { force: true });
      }
    }

    writeIfChanged(path.join(config.vaultDir, INDEX_NOTE), renderIndex(projects));
  } catch (err) {
    console.error('vault sync failed:', err.message);
  }
}

let timer = null;
export function scheduleVaultSync(db) {
  if (!config.vaultDir) return;
  clearTimeout(timer);
  timer = setTimeout(() => syncVault(db), 1500);
  timer.unref?.();
}
