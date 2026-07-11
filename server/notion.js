// Manual, one-way push to a Notion database. Only runs when the user clicks
// "Sync to Notion" — nothing here is called automatically, so an offline or
// intermittent network never produces background failures.
//
// Milestone is the source of truth: each project becomes/updates a Notion
// page; projects deleted in Milestone get their Notion page archived. A map
// of milestone-id -> notion-page-id is kept in the settings table.

import { config } from './config.js';
import { getSetting, setSetting } from './db.js';

const API = 'https://api.notion.com/v1';
const NOTION_VERSION = '2022-06-28';
const PRIORITY = ['Low', 'Normal', 'High', 'Urgent'];

export function notionConfigured(db) {
  if (!config.notion.token) return false;
  return !!(config.notion.databaseId || config.notion.parentPageId || getSetting(db, 'notion_database_id'));
}

async function notionFetch(path, method, body) {
  let res;
  try {
    res = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${config.notion.token}`,
        'Notion-Version': NOTION_VERSION,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    // DNS/connection failure — the common case on an offline network.
    throw new Error("Couldn't reach Notion — check the network connection.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || `Notion API error ${res.status}`);
  return data;
}

// Notion select / multi-select option names may not contain commas.
const optName = (s) => String(s).replace(/,/g, ' ').trim().slice(0, 100) || '—';
const text = (s) => (s ? [{ text: { content: String(s).slice(0, 1900) } }] : []);

function loadProjects(db) {
  const projects = db.prepare('SELECT * FROM projects ORDER BY sort_order, id').all();
  const tasks = db.prepare('SELECT project_id, title, done FROM tasks ORDER BY position, id').all();
  const labels = new Map(db.prepare('SELECT key, label FROM statuses').all().map((s) => [s.key, s.label]));
  for (const p of projects) {
    p.tags = JSON.parse(p.tags);
    p.tasks = tasks.filter((t) => t.project_id === p.id);
    p.statusLabel = labels.get(p.status) || p.status;
  }
  return projects;
}

function pageProperties(p) {
  return {
    Name: { title: text(p.title) },
    Type: { select: { name: optName(p.category) } },
    Status: { select: { name: optName(p.statusLabel) } },
    Tags: { multi_select: p.tags.map((t) => ({ name: optName(t) })) },
    'Money?': { checkbox: !!p.money },
    Priority: { select: { name: PRIORITY[p.priority] || 'Normal' } },
    Description: { rich_text: text(p.notes) },
    MilestoneID: { number: p.id },
  };
}

// Checklist as to-do blocks, added when a page is first created.
function todoBlocks(p) {
  return p.tasks.slice(0, 100).map((t) => ({
    object: 'block',
    type: 'to_do',
    to_do: { rich_text: text(t.title), checked: !!t.done },
  }));
}

async function createDatabase() {
  return notionFetch('/databases', 'POST', {
    parent: { type: 'page_id', page_id: config.notion.parentPageId },
    title: [{ type: 'text', text: { content: 'Milestone Projects' } }],
    properties: {
      Name: { title: {} },
      Type: { select: {} },
      Status: { select: {} },
      Tags: { multi_select: {} },
      'Money?': { checkbox: {} },
      Priority: { select: {} },
      Description: { rich_text: {} },
      MilestoneID: { number: {} },
    },
  });
}

async function resolveDatabaseId(db) {
  if (config.notion.databaseId) return config.notion.databaseId;
  const stored = getSetting(db, 'notion_database_id');
  if (stored) return stored;
  if (!config.notion.parentPageId) {
    throw new Error('Set NOTION_DATABASE_ID or NOTION_PARENT_PAGE_ID.');
  }
  const created = await createDatabase();
  setSetting(db, 'notion_database_id', created.id);
  return created.id;
}

export async function syncToNotion(db) {
  if (!config.notion.token) throw new Error('NOTION_TOKEN is not set.');
  const databaseId = await resolveDatabaseId(db);
  const projects = loadProjects(db);
  const map = JSON.parse(getSetting(db, 'notion_map') || '{}');

  let created = 0, updated = 0, archived = 0;
  const live = new Set();

  for (const p of projects) {
    live.add(String(p.id));
    const properties = pageProperties(p);
    const pageId = map[p.id];
    if (pageId) {
      await notionFetch(`/pages/${pageId}`, 'PATCH', { properties, archived: false });
      updated++;
    } else {
      const page = await notionFetch('/pages', 'POST', {
        parent: { database_id: databaseId },
        properties,
        children: todoBlocks(p),
      });
      map[p.id] = page.id;
      created++;
    }
    // Persist the map incrementally so a mid-sync failure doesn't duplicate
    // already-created pages on the next attempt.
    setSetting(db, 'notion_map', JSON.stringify(map));
  }

  for (const [pid, pageId] of Object.entries(map)) {
    if (live.has(pid)) continue;
    try {
      await notionFetch(`/pages/${pageId}`, 'PATCH', { archived: true });
      archived++;
    } catch { /* page already gone in Notion — drop it from the map anyway */ }
    delete map[pid];
    setSetting(db, 'notion_map', JSON.stringify(map));
  }

  return { created, updated, archived, total: projects.length };
}
