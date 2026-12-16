#!/usr/bin/env bash
# Tests for charm-backup.sh, using stub pg_dump/pg_restore on PATH.
#
# The script's own guarantees are what matter here: a dump is only published
# under its final name after it has been verified, a failed verification leaves
# nothing behind, and old files are pruned. pg_dump itself is assumed correct.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/deploy/charm-backup.sh"
FAILURES=0

fail() {
	echo "  not ok - $1"
	FAILURES=$((FAILURES + 1))
}
pass() {
	echo "  ok - $1"
}

setup() {
	WORK="$(mktemp -d)"
	BIN="$WORK/bin"
	DEST="$WORK/backups"
	mkdir -p "$BIN" "$DEST"
	export PATH="$BIN:$PATH"
	export DATABASE_URL="postgresql://stub/db"
}

cleanup() {
	rm -rf "$WORK"
}

stub_ok() {
	cat >"$BIN/pg_dump" <<'EOF'
#!/usr/bin/env bash
out=""
while [[ $# -gt 0 ]]; do
	case "$1" in
	--file=*) out="${1#--file=}" ;;
	--file) out="$2"; shift ;;
	esac
	shift
done
[[ -n "$out" ]] || exit 1
printf 'STUBDUMP' >"$out"
EOF
	chmod +x "$BIN/pg_dump"
	cat >"$BIN/pg_restore" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
	chmod +x "$BIN/pg_restore"
}

stub_bad_dump() {
	cat >"$BIN/pg_dump" <<'EOF'
#!/usr/bin/env bash
echo "pg_dump: connection refused" >&2
exit 1
EOF
	chmod +x "$BIN/pg_dump"
	cat >"$BIN/pg_restore" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
	chmod +x "$BIN/pg_restore"
}

stub_unverifiable() {
	cat >"$BIN/pg_dump" <<'EOF'
#!/usr/bin/env bash
out=""
while [[ $# -gt 0 ]]; do
	case "$1" in
	--file=*) out="${1#--file=}" ;;
	esac
	shift
done
printf 'NOTANARCHIVE' >"$out"
EOF
	chmod +x "$BIN/pg_dump"
	cat >"$BIN/pg_restore" <<'EOF'
#!/usr/bin/env bash
# A dump that cannot be listed is not a backup.
echo "pg_restore: input file does not appear to be a valid archive" >&2
exit 1
EOF
	chmod +x "$BIN/pg_restore"
}

echo "charm-backup.sh"

# 1. A good dump is published under its final name.
setup
stub_ok
if out=$("$SCRIPT" "$DEST" 2>&1); then
	count=$(find "$DEST" -name 'charm-*.dump' -type f | wc -l | tr -d ' ')
	[[ "$count" == "1" ]] && pass "publishes exactly one archive" || fail "expected 1 archive, found $count"
	find "$DEST" -name '*.partial' | grep -q . && fail "left a .partial file behind" || pass "leaves no .partial file"
	content=$(cat "$DEST"/charm-*.dump)
	[[ "$content" == "STUBDUMP" ]] && pass "archive has the dumped content" || fail "archive content wrong: $content"
else
	fail "script failed on a good dump: $out"
fi
cleanup

# 2. A failing pg_dump leaves nothing behind and exits nonzero.
setup
stub_bad_dump
if "$SCRIPT" "$DEST" >/dev/null 2>&1; then
	fail "script must fail when pg_dump fails"
else
	pass "exits nonzero when pg_dump fails"
fi
leftover=$(find "$DEST" -type f | wc -l | tr -d ' ')
[[ "$leftover" == "0" ]] && pass "leaves no files" || fail "left $leftover file(s)"
cleanup

# 3. A dump that cannot be verified is discarded, not renamed into place.
setup
stub_unverifiable
if "$SCRIPT" "$DEST" >/dev/null 2>&1; then
	fail "an unverifiable dump must not count as success"
else
	pass "exits nonzero on an unverifiable dump"
fi
published=$(find "$DEST" -name 'charm-*.dump' | wc -l | tr -d ' ')
[[ "$published" == "0" ]] && pass "no unverified archive is published" || fail "$published unverified archive(s) published"
cleanup

# 4. Old files are pruned, recent ones are kept.
setup
stub_ok
touch -d '30 days ago' "$DEST/charm-old.dump"
"$SCRIPT" "$DEST" 14 >/dev/null 2>&1
[[ -e "$DEST/charm-old.dump" ]] && fail "a 30-day-old dump should be pruned" || pass "prunes dumps past the retention window"
newest=$(find "$DEST" -name 'charm-*.dump' | wc -l | tr -d ' ')
[[ "$newest" == "1" ]] && pass "keeps the fresh dump" || fail "expected 1 fresh dump, found $newest"
cleanup

# 5. Missing DATABASE_URL and no env file is a clear error.
setup
stub_ok
unset DATABASE_URL
unset BACKUP_DATABASE_URL
if out=$(HOME=/nonexistent "$SCRIPT" "$DEST" 2>&1); then
	fail "must refuse without DATABASE_URL"
else
	echo "$out" | grep -q "DATABASE_URL" && pass "reports the missing variable" || fail "unclear error: $out"
fi
cleanup

# 6. BACKUP_DATABASE_URL takes precedence over DATABASE_URL (for RLS / dedicated backup roles).
setup
cat >"$BIN/pg_dump" <<'EOF'
#!/usr/bin/env bash
out=""
dsn=""
while [[ $# -gt 0 ]]; do
	case "$1" in
	--file=*) out="${1#--file=}" ;;
	--dbname=*) dsn="${1#--dbname=}" ;;
	esac
	shift
done
[[ -n "$out" ]] || exit 1
printf '%s' "$dsn" >"$out"
EOF
chmod +x "$BIN/pg_dump"
cat >"$BIN/pg_restore" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod +x "$BIN/pg_restore"
export BACKUP_DATABASE_URL="postgresql://backup_role/charm"
if "$SCRIPT" "$DEST" >/dev/null 2>&1; then
	got=$(cat "$DEST"/charm-*.dump)
	[[ "$got" == "postgresql://backup_role/charm" ]] && pass "prefers BACKUP_DATABASE_URL over DATABASE_URL" || fail "expected BACKUP_DATABASE_URL, got: $got"
else
	fail "script failed when BACKUP_DATABASE_URL is set"
fi
unset BACKUP_DATABASE_URL
cleanup

# 7. Multi-tenant discovery backs up every unique database in CHARM_TENANT_DIR.
setup
stub_ok
unset DATABASE_URL
unset BACKUP_DATABASE_URL
TDIR="$WORK/tenants"
mkdir -p "$TDIR"
printf 'DATABASE_URL=postgresql://stub/charm\n' >"$TDIR/default.env"
printf 'DATABASE_URL=postgresql://stub/charm_alice\n' >"$TDIR/alice.env"
if CHARM_TENANT_DIR="$TDIR" "$SCRIPT" "$DEST" >/dev/null 2>&1; then
	count=$(find "$DEST" -name 'charm-*.dump' -type f | wc -l | tr -d ' ')
	[[ "$count" == "2" ]] && pass "backs up all tenant databases from CHARM_TENANT_DIR" || fail "expected 2 tenant dumps, found $count"
	find "$DEST" -name 'charm-charm_alice-*.dump' | grep -q . && pass "names non-default tenant dump by dbname" || fail "missing charm_alice dump"
else
	fail "script failed on multi-tenant CHARM_TENANT_DIR"
fi
cleanup

echo
if [[ "$FAILURES" -eq 0 ]]; then
	echo "结果：通过"
	exit 0
fi
echo "结果：$FAILURES 项失败"
exit 1
