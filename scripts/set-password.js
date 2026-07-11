// Sets (or resets) the single-user password and logs out all sessions.
// Interactive:      npm run set-password
// Non-interactive:  MILESTONE_PASSWORD='...' npm run set-password
// With --if-unset, exits without touching an already-set password (used by
// the Docker entrypoint so restarts never reset it or revoke sessions).

import readline from 'node:readline';
import { openDb } from '../server/db.js';
import { setPassword, destroyAllSessions, getPasswordHash } from '../server/auth.js';

const MIN_LENGTH = 10;

function promptHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const write = rl._writeToOutput.bind(rl);
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
    rl._writeToOutput = (s) => {
      // Echo the prompt itself but mask typed characters.
      if (s.includes(question)) write(question);
    };
  });
}

async function main() {
  if (process.argv.includes('--if-unset')) {
    const db = openDb();
    const alreadySet = Boolean(getPasswordHash(db));
    db.close();
    if (alreadySet) {
      console.log('Password already set — leaving it unchanged.');
      return;
    }
  }

  let password = process.env.MILESTONE_PASSWORD;
  if (!password) {
    if (!process.stdin.isTTY) {
      console.error('No TTY. Set MILESTONE_PASSWORD instead.');
      process.exit(1);
    }
    password = await promptHidden('New password: ');
    const confirm = await promptHidden('Confirm password: ');
    if (password !== confirm) {
      console.error('Passwords do not match.');
      process.exit(1);
    }
  }
  if (password.length < MIN_LENGTH) {
    console.error(`Password must be at least ${MIN_LENGTH} characters.`);
    process.exit(1);
  }

  const db = openDb();
  setPassword(db, password);
  destroyAllSessions(db);
  db.close();
  console.log('Password set. All existing sessions were logged out.');
}

main();
