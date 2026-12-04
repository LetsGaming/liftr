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

container_id() {
  docker compose ps -a -q liftr
}

# The first seed downloads images and can outlast the healthcheck's start period, so an early
# "unhealthy" is not final.
wait_healthy() {
  local deadline=$((SECONDS + 600)) status
  while true; do
    status=$(docker inspect --format='{{.State.Health.Status}}' "$(container_id)") || status=unknown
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
      .prepare(\"INSERT OR REPLACE INTO settings (user_id, key, value) VALUES ('00000000-0000-4000-8000-000000000001', 'ciRehearsal', ?)\")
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
# The restart policy would otherwise hide a first start that crashed.
restarts=$(docker inspect --format='{{.RestartCount}}' "$(container_id)")
[[ "$restarts" == 0 ]] || fail "The container restarted during the first start (RestartCount: $restarts)"
assert_seeded

echo "--- back up"
set_marker backed-up
# A child shell without -e behaves like the host shell the guide asks for; its exit status is the
# status of the block's last command list.
bash -c "$backup_commands" || fail "The backup commands failed"
backups=("$HOME"/liftr-backups/liftr-*.db)
[[ ${#backups[@]} -eq 1 && -s "${backups[0]}" ]] || fail "Expected exactly one non-empty backup file"
set_marker changed

# The guide says to set backup to another path to restore a different file.
bad_restore=$(sed 's|^backup=.*|backup="$BAD_BACKUP"|' <<<"$restore_commands")
[[ "$bad_restore" == *'backup="$BAD_BACKUP"'* ]] || fail "The restore commands have no backup= line"
export BAD_BACKUP

assert_restore_rejects() {
  BAD_BACKUP=$1
  if bash -c "$bad_restore" 2>&1 | tee "$work/rejected.log"; then
    fail "A restore from $2 succeeded"
  fi
  ! grep -q "previous database kept in " "$work/rejected.log" || fail "A restore from $2 replaced the database"
  # A rejection inside the container leaves the service stopped.
  docker compose up -d --wait liftr
  assert_marker changed
  [[ -z "$(pre_restore_dirs)" ]] || fail "A restore from $2 left a pre-restore directory"
}

echo "--- restore from an empty file must fail"
: >"$work/empty.db"
assert_restore_rejects "$work/empty.db" "an empty file"

# Not empty, so it passes the host check and reaches the validation inside the container.
echo "--- restore from a truncated file must fail"
head -c 4096 "${backups[0]}" >"$work/truncated.db"
[[ -s "$work/truncated.db" ]] || fail "The truncated backup is empty"
assert_restore_rejects "$work/truncated.db" "a truncated file"

echo "--- restore the backup"
bash -c "$restore_commands" 2>&1 | tee "$work/restore.log" || fail "The restore commands failed"
grep -q "previous database kept in " "$work/restore.log" || fail "The restore did not report the previous database"
[[ "$(tail -n 1 "$work/restore.log")" == ok ]] || fail "The integrity check after the restore did not print ok"
assert_marker backed-up

echo "--- state after the restore"
wait_healthy
assert_seeded
echo "Rehearsal passed."
