import path from 'node:path';
import express from 'express';
import { config } from './config.js';
import { openDb } from './db.js';
import { createApi } from './routes.js';
import { securityHeaders, rejectCrossSite } from './security.js';
import { pruneExpiredSessions, pruneLoginAttempts, getPasswordHash } from './auth.js';
import { syncVault } from './vault.js';

const db = openDb();
syncVault(db); // full mirror on boot (no-op unless VAULT_DIR is set)
const app = express();

app.disable('x-powered-by');
// Trust X-Forwarded-* only from the local reverse proxy, so req.ip (used for
// login rate limiting) is the real client address.
app.set('trust proxy', 'loopback');

app.use(securityHeaders);
app.use(rejectCrossSite);
app.use(express.json({ limit: config.bodyLimit }));

app.use('/api', createApi(db));

app.use(express.static(path.join(config.root, 'public'), {
  index: 'index.html',
  etag: true,
  maxAge: 0,
}));

// Catches errors thrown outside the API router (e.g. body-parser failures),
// which would otherwise render Express's default HTML error page.
app.use((err, req, res, next) => {
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'bad_json' });
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'payload_too_large' });
  console.error(err);
  res.status(500).json({ error: 'internal' });
});

const server = app.listen(config.port, config.host, () => {
  console.log(`Milestone listening on http://${config.host}:${config.port}`);
  if (config.vaultDir) console.log(`Mirroring projects to vault folder: ${config.vaultDir}`);
  if (!getPasswordHash(db)) {
    console.log('No password set yet — run: npm run set-password');
  }
});

const janitor = setInterval(() => {
  pruneExpiredSessions(db);
  pruneLoginAttempts();
}, 60 * 60 * 1000);

function shutdown() {
  clearInterval(janitor);
  server.close(() => {
    db.close();
    process.exit(0);
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
