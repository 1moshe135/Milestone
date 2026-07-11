// Consistent online backup of the SQLite database (safe while the app runs).
// Keeps the most recent 30 backups in DATA_DIR/backups.

import fs from 'node:fs';
import path from 'node:path';
import { openDb } from '../server/db.js';
import { config } from '../server/config.js';

const KEEP = 30;

async function main() {
  const dir = path.join(config.dataDir, 'backups');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const target = path.join(dir, `milestone-${stamp}.db`);

  const db = openDb();
  await db.backup(target);
  db.close();
  console.log(`Backup written: ${target}`);

  const old = fs.readdirSync(dir).filter((f) => f.endsWith('.db')).sort().reverse().slice(KEEP);
  for (const f of old) fs.unlinkSync(path.join(dir, f));
}

main();
