#!/bin/bash
# npm run build first. Runs the app against a fake Telegram and restarts it mid-way.
set -e
rm -f /tmp/fake-telegram.json
start() {
  TELEGRAM_API_ID=1 TELEGRAM_API_HASH=test ONYXBASE_SESSION_SECRET=integration-test-secret-integration-test ONYXBASE_ADMIN_PHONE=+919000000001 \
    NODE_OPTIONS="--require $PWD/tests/fake-telegram.cjs" npx next start -p 3111 >/tmp/it-server.log 2>&1 &
  SERVER=$!
  for i in $(seq 1 60); do curl -sf http://127.0.0.1:3111/api/health >/dev/null && return; sleep 1; done
  echo server did not start; cat /tmp/it-server.log; exit 1
}
stop() { kill $SERVER 2>/dev/null || true; pkill -f "next start -p 3111" 2>/dev/null || true; pkill -f next-server 2>/dev/null || true; sleep 2; }
trap stop EXIT
start
node tests/integration.mjs
stop
echo "--- restart: data must come back from Saved Messages ---"
start
curl -s -H "Authorization: Bearer $(cat /tmp/it-key)" -H 'Content-Type: application/json' -d '{"cmd":"GET","key":"a"}' http://127.0.0.1:3111/api/v10/kv; echo
