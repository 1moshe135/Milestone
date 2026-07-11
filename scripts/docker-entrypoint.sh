#!/bin/sh
set -e

# First-boot convenience: if MILESTONE_PASSWORD is provided and no password
# has been set yet, set it. An existing password is never overwritten, so
# restarts don't reset it or log out sessions; to change the password later
# run: docker exec -it <container> npm run set-password
if [ -n "$MILESTONE_PASSWORD" ]; then
  node scripts/set-password.js --if-unset
fi

exec node server/index.js
