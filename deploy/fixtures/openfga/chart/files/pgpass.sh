#!/bin/sh
# The OpenFGA server's database password, kept current from the secret store (`templates/server.yaml` runs it as the
# pod's native sidecar; `tests/deploy/test_the_workbench_logs_in_to_its_database_only_on_logins_the_store_issues.py`
# runs it against the pinned store and PostgreSQL).
#
# OpenFGA v1.18.3 connects as one user fixed at its start, and reads its password from the PostgreSQL password file
# that `PGPASSFILE` names at every new connection (pkg/storage/postgres/postgres.go, `createBeforeConnect`; a file
# readable by group or others is ignored, so it is written 0600). MEASURED 2026-12-03: after the role's password
# changed and the file was rewritten, the running server's new connections logged in, with no restart; with the file
# named in the URI's `passfile` instead, read once at start, every request after the change failed 500.
#
# The store holds that user as a static role (`$STORE_CREDS`, `clients/<id>/database/static-creds/<role>`): it sets
# the password every rotation period, and again whenever it writes the role, which a store that starts empty does on
# each start of its own. A read changes nothing, so every replica reads the same password. The store answers the
# seconds left until its next rotation (`ttl`), and this script reads again one second past it; it also reads every
# `$STORE_POLL` seconds, so a password the store set out of schedule (its restart, an operator's `rotate-role`), which
# refuses the server's next login, is replaced in the file within that. The file is rewritten only when the password
# changed; a session already open keeps its login until the server's `connMaxLifetime` ends it. The release's
# pre-delete hook runs it with `--once` before it ends the login (`templates/retire-login.yaml`).
#
# The store token comes from a Kubernetes login on the pod's projected token and is revoked as soon as the read is
# done. A read that fails (the store unreachable, or the static role not written yet) is tried again every
# `$STORE_RETRY` seconds, the file left as it is; with `--once` one read is made and its failure ends the script.
#
# Environment: BAO_ADDR, STORE_AUTH_MOUNT, STORE_ROLE, STORE_TOKEN_FILE, STORE_CREDS (the static-creds path),
# PGPASS_FILE (where the password file is written), PGPASS_USER (the user it is for), STORE_POLL and STORE_RETRY
# (seconds; 30 and 5 by default).
set -eu
: "${BAO_ADDR:?the secret store}" "${STORE_AUTH_MOUNT:?its Kubernetes auth mount}" "${STORE_ROLE:?the store role}"
: "${STORE_TOKEN_FILE:?the projected token}" "${STORE_CREDS:?the static-creds path}" "${PGPASS_FILE:?the password file}"
: "${PGPASS_USER:?the database user}"
POLL=${STORE_POLL:-30}
RETRY=${STORE_RETRY:-5}
export BAO_ADDR
current=""

refresh() {
  token=$(bao write -field=token "auth/$STORE_AUTH_MOUNT/login" role="$STORE_ROLE" jwt=@"$STORE_TOKEN_FILE") || return 1
  answer=$(BAO_TOKEN=$token bao read -format=json "$STORE_CREDS") || { BAO_TOKEN=$token bao token revoke -self >/dev/null 2>&1; return 1; }
  BAO_TOKEN=$token bao token revoke -self >/dev/null 2>&1 || true
  password=$(printf '%s' "$answer" | sed -n 's/.*"password": *"\([^"]*\)".*/\1/p')
  ttl=$(printf '%s' "$answer" | sed -n 's/.*"ttl": *\([0-9]*\).*/\1/p')
  [ -n "$password" ] && [ -n "$ttl" ] || { echo "the store answered no password and ttl at $STORE_CREDS" >&2; return 1; }
  next=$((ttl + 1))
  [ "$next" -le "$POLL" ] || next=$POLL
  [ "$password" != "$current" ] || return 0
  # A password file escapes ':' and '\' in a field.
  escaped=$(printf '%s' "$password" | sed 's/\\/\\\\/g; s/:/\\:/g')
  # Inside `if refresh` errexit is off, so a failed write is a failed read, and the password is not taken as written.
  (umask 077 && printf '*:*:*:%s:%s\n' "$PGPASS_USER" "$escaped" > "$PGPASS_FILE.new") || return 1
  mv "$PGPASS_FILE.new" "$PGPASS_FILE" || return 1
  current=$password
  echo "wrote the database password of $PGPASS_USER; the store rotates it in ${ttl}s"
}

if [ "${1:-}" = "--once" ]; then
  refresh
  exit
fi
while :; do
  if refresh; then sleep "$next"; else echo "could not read the database password; trying again in ${RETRY}s" >&2; sleep "$RETRY"; fi
done
