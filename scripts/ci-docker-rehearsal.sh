#!/usr/bin/env bash
# Checks a freshly started compose stack: first seed, then backup and restore with the commands
# taken from the deployment guide. Run from the repository root. It replaces the stack's database,
# so never point it at a real install.
set -euo pipefail

DOC=docs/operations/docker-deployment.md

fail() {
  echo "::error::$1"
  exit 1
}

# Prints the first bash block under the given "### " heading of the guide.
doc_block() {
  awk -v heading="### $1" '
    { sub(/\r$/, "") }
    in_block && $0 == "```" { exit }
    in_block { print; next }
    $0 == heading { in_section = 1; next }
    in_section && $0 == "```bash" { in_block = 1; next }
    in_section && /^##/ { exit }
  ' "$DOC"
}

# The first seed downloads images and can outlast the healthcheck's start period, so an early
# "unhealthy" is not final.
wait_healthy() {
  local deadline=$((SECONDS + 600)) status
  while true; do
    status=$(docker inspect --format='{{.State.Health.Status}}' "$(docker compose ps -a -q liftr)") || status=unknown
    if [[ "$status" == healthy ]]; then
      echo "Container is healthy."
      return
    fi
    ((SECONDS < deadline)) || fail "Container did not become healthy (status: $status)"
    sleep 5
  done
}

node_in_container() {
  docker compose exec -T -w /app/packages/db liftr node -e "$@"
}

assert_seeded() {
  node_in_container "
    const D = require('better-sqlite3');
    const db = new D('/data/liftr.db', { readonly: true });
    for (const table of ['standards', 'run_standards']) {
      const rows = db.prepare('SELECT count(*) AS n FROM ' + table).get().n;
      console.log(table + ': ' + rows + ' rows');
      if (rows === 0) process.exitCode = 1;
    }
  " || fail "A standards table is empty or unreadable"
  docker compose exec -T liftr test -f /data/images/muscles/back-body.svg || fail "back-body.svg is missing"
  docker compose exec -T liftr test -f /data/images/.seeded-muscles || fail "The .seeded-muscles marker is missing"
}

set_marker() {
  node_in_container "
    const D = require('better-sqlite3');
    new D('/data/liftr.db')
      .prepare(\"INSERT OR REPLACE INTO settings (key, value) VALUES ('ciRehearsal', ?)\")
      .run(JSON.stringify(process.argv[1]));
  " "$1"
}

assert_marker() {
  local actual
  actual=$(node_in_container "
    const D = require('better-sqlite3');
    const db = new D('/data/liftr.db', { readonly: true });
    const row = db.prepare(\"SELECT value FROM settings WHERE key = 'ciRehearsal'\").get();
    console.log(row ? JSON.parse(row.value) : 'no marker row');
  ")
  [[ "$actual" == "$1" ]] || fail "Marker row: expected '$1', found '$actual'"
}

pre_restore_dirs() {
  docker compose exec -T liftr sh -c 'ls -d /data/pre-restore-* 2>/dev/null || true'
}

backup_commands=$(doc_block "Back up")
restore_commands=$(doc_block "Restore")
[[ "$backup_commands" == *backup.js* ]] || fail "No backup commands found in $DOC"
[[ "$restore_commands" == *"previous database kept"* ]] || fail "No restore commands found in $DOC"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

echo "--- first start"
wait_healthy
assert_seeded

echo "--- back up"
set_marker backed-up
# A child shell without -e behaves like the host shell the guide asks for; its exit status is the
# status of the block's last command list.
bash -c "$backup_commands" || fail "The backup commands failed"
backups=("$HOME"/liftr-backups/liftr-*.db)
[[ ${#backups[@]} -eq 1 && -s "${backups[0]}" ]] || fail "Expected exactly one non-empty backup file"
set_marker changed

echo "--- restore from an empty file must fail"
export EMPTY_BACKUP="$work/empty.db"
: >"$EMPTY_BACKUP"
# The guide says to set backup to another path to restore a different file.
empty_restore=$(sed 's|^backup=.*|backup="$EMPTY_BACKUP"|' <<<"$restore_commands")
[[ "$empty_restore" == *'backup="$EMPTY_BACKUP"'* ]] || fail "The restore commands have no backup= line"
if bash -c "$empty_restore"; then
  fail "A restore from an empty file succeeded"
fi
assert_marker changed
[[ -z "$(pre_restore_dirs)" ]] || fail "A restore from an empty file replaced the database"
wait_healthy

echo "--- restore the backup"
bash -c "$restore_commands" 2>&1 | tee "$work/restore.log" || fail "The restore commands failed"
grep -q "previous database kept in " "$work/restore.log" || fail "The restore did not report the previous database"
[[ "$(tail -n 1 "$work/restore.log")" == ok ]] || fail "The integrity check after the restore did not print ok"
assert_marker backed-up

echo "--- state after the restore"
wait_healthy
assert_seeded
echo "Rehearsal passed."
