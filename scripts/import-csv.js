// Imports projects from a CSV export (e.g. Notion) into Milestone.
//   node scripts/import-csv.js path/to/projects.csv
// Expected headers (case-insensitive, order-free):
//   Name, type, Checkbox, Status, Description, money issue?, Tags
// Rows whose Name already exists are skipped, so re-running is safe.

import fs from 'node:fs';
import { openDb } from '../server/db.js';
import { importCsv } from '../server/importer.js';
import { syncVault } from '../server/vault.js';

const file = process.argv[2];
if (!file) {
  console.error('Usage: node scripts/import-csv.js <file.csv>');
  process.exit(1);
}

const db = openDb();
const { imported, skipped } = importCsv(db, fs.readFileSync(file, 'utf8'));
syncVault(db);
db.close();
console.log(`Imported ${imported} project(s), skipped ${skipped} already present.`);
