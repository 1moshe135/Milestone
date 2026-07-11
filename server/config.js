import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

function int(name, fallback) {
  const v = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(v) ? v : fallback;
}

const cookieSecure = process.env.COOKIE_SECURE !== 'false';

export const config = {
  root,
  port: int('PORT', 3000),
  host: process.env.HOST || '127.0.0.1',
  dataDir: path.resolve(root, process.env.DATA_DIR || 'data'),
  sessionDays: int('SESSION_DAYS', 30),
  cookieSecure,
  // __Host- prefix: browser enforces Secure, Path=/, and no Domain attribute,
  // which pins the cookie to exactly this origin.
  cookieName: cookieSecure ? '__Host-milestone' : 'milestone',
  loginWindowMs: 15 * 60 * 1000,
  loginMaxAttempts: 8,
  bodyLimit: '2mb', // roomy enough for CSV/JSON imports
  // Folder inside an Obsidian vault to mirror projects into (one .md per
  // project + an index note). Unset = mirroring disabled.
  vaultDir: process.env.VAULT_DIR ? path.resolve(process.env.VAULT_DIR) : null,

  // Notion sync (manual, one-way push). Set the token plus EITHER an existing
  // database id OR a parent page id (a database is then created under it once,
  // and its id remembered). Unset = the Sync-to-Notion button stays hidden.
  notion: {
    token: process.env.NOTION_TOKEN || null,
    databaseId: process.env.NOTION_DATABASE_ID || null,
    parentPageId: process.env.NOTION_PARENT_PAGE_ID || null,
  },
};
