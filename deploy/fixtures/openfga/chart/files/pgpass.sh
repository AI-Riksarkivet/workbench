#!/bin/sh
# The OpenFGA server's database password, kept current from the secret store (`templates/server.yaml` runs it as the
# pod's native sidecar, `tests/deploy/test_openfga_serves_on_a_password_the_store_rotates.py` runs it against the pinned
# store and PostgreSQL).
#
# OpenFGA v1.18.3 connects as one user fixed at its start, and reads its password from the PostgreSQL password file
# that `PGPASSFILE` names at every new connection (pkg/storage/postgres/postgres.go, `createBeforeConnect`; a file
# readable by group or others is ignored, so it is written 0600). MEASURED 2026-12-03: after the role's password
# changed and the file was rewritten, the running server's new connections logged in, with no restart; with the file
# named in the URI's `passfile` instead, read once at start, every request after the change failed 500.
#
# So the store rotates the password of that one user: each read of `$STORE_LOGINS` (a database role whose creation
# statement sets the user's password, valid until the read's lease ends) sets a new one, written here at once. The
# file is read again at half the lease, so a password always outlives the read that replaces it; a session already
# open keeps its login until the server's `connMaxLifetime` ends it.
#
# The store token comes from a Kubernetes login on the pod's projected token and is revoked as soon as the read is
# done. Failure to reach the store is retried every 10 s, the current password standing until its lease ends; with
# `--once` the first failure ends the script.
#
# Environment: BAO_ADDR, STORE_AUTH_MOUNT, STORE_ROLE, STORE_TOKEN_FILE, STORE_LOGINS (the creds path), PGPASS_FILE
# (where the password file is written), PGPASS_USER (the user it is for).
set -eu
: "${BAO_ADDR:?the secret store}" "${STORE_AUTH_MOUNT:?its Kubernetes auth mount}" "${STORE_ROLE:?the store role}"
: "${STORE_TOKEN_FILE:?the projected token}" "${STORE_LOGINS:?the creds path}" "${PGPASS_FILE:?the password file}"
: "${PGPASS_USER:?the database user}"
export BAO_ADDR

rotate() {
  token=$(bao write -field=token "auth/$STORE_AUTH_MOUNT/login" role="$STORE_ROLE" jwt=@"$STORE_TOKEN_FILE") || return 1
  answer=$(BAO_TOKEN=$token bao read -format=json "$STORE_LOGINS") || { BAO_TOKEN=$token bao token revoke -self >/dev/null 2>&1; return 1; }
  BAO_TOKEN=$token bao token revoke -self >/dev/null 2>&1 || true
  password=$(printf '%s' "$answer" | sed -n 's/.*"password": *"\([^"]*\)".*/\1/p')
  lease=$(printf '%s' "$answer" | sed -n 's/.*"lease_duration": *\([0-9]*\).*/\1/p')
  [ -n "$password" ] && [ -n "$lease" ] || { echo "the store answered no password and lease at $STORE_LOGINS" >&2; return 1; }
  # A password file escapes ':' and '\' in a field.
  escaped=$(printf '%s' "$password" | sed 's/\\/\\\\/g; s/:/\\:/g')
  (umask 077 && printf '*:*:*:%s:%s\n' "$PGPASS_USER" "$escaped" > "$PGPASS_FILE.new")
  mv "$PGPASS_FILE.new" "$PGPASS_FILE"
  next=$((lease / 2))
  echo "rotated the database password of $PGPASS_USER, valid ${lease}s; next in ${next}s"
}

if [ "${1:-}" = "--once" ]; then
  rotate
  exit
fi
while :; do
  if rotate; then sleep "$next"; else echo "could not rotate the database password; trying again in 10s" >&2; sleep 10; fi
done
