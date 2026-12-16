#!/usr/bin/env bash
# Charm 数据库备份。
#
# 用法：charm-backup <目标目录> [保留天数]
#   默认保留 14 天。需要 DATABASE_URL，通常在 /etc/charm/charm.env 里。
#
# 这个脚本刻意做三件事，缺一件就等于没有备份：
#   1. 用 pg_dump 的自定义格式（-Fc），可以单表恢复，也比纯 SQL 小；
#   2. 落盘后用 pg_restore --list 校验一遍，确认文件是可读的归档；
#   3. 按天数清理旧文件，避免磁盘被慢慢吃满。
set -euo pipefail

# 不继承调用者的工作目录。
#
# cron 以 charm 身份运行、HOME 是 /root；手动调试时常见 `sudo -u charm`，同样
# 落在一个它进不去的目录里。脚本本身不会因此读错文件（路径全是绝对路径），但
# 结尾的 find 清理会报 "Failed to restore initial working directory" 并以 1 退出
# ——备份文件其实写成了，退出码却说失败，定时任务里这种「假失败」最容易被忽略。
cd /

DEST="${1:?用法: charm-backup <目标目录> [保留天数]}"
KEEP_DAYS="${2:-14}"

if [[ -z "${BACKUP_DATABASE_URL:-}" && -z "${DATABASE_URL:-}" ]]; then
	if [[ -r /etc/charm/charm.env ]]; then
		# shellcheck disable=SC1091
		set -a
		. /etc/charm/charm.env
		set +a
	fi
fi

if [[ -z "${BACKUP_DATABASE_URL:-}" && -z "${DATABASE_URL:-}" ]]; then
	echo "charm-backup: DATABASE_URL 未设置，也没有可读的 /etc/charm/charm.env" >&2
	exit 1
fi

mkdir -p "$DEST"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
FILE="$DEST/charm-$STAMP.dump"
TMP="$FILE.partial"

cleanup() {
	rm -f "$TMP"
}
trap cleanup EXIT

# 生产库开了 FORCE ROW LEVEL SECURITY，应用角色（charm）刻意不带 BYPASSRLS：
# 直接用应用角色跑 pg_dump 会被 RLS 策略拒掉（带 --enable-row-security 则会导出空表）。
# 正确做法是由 root 通过本地 peer 身份以 postgres 导出（不把 BYPASSRLS 凭据写进应用可读的 env），
# 或由调用方显式传 BACKUP_DATABASE_URL（托管/远程库场景）。
dump_local_as_postgres() {
	local url="$1"
	local no_query="${url%%\?*}"
	local after_scheme="${no_query#*://}"
	local hostport="${after_scheme%%/*}"
	hostport="${hostport##*@}"
	local host="${hostport%:*}"
	local dbname="${after_scheme#*/}"
	if [[ -z "$dbname" || "$dbname" == "$after_scheme" ]]; then
		return 1
	fi
	case "$host" in
		127.0.0.1|localhost|"::1"|"[::1]") ;;
		*) return 1 ;;
	esac
	command -v sudo >/dev/null 2>&1 || return 1
	id postgres >/dev/null 2>&1 || return 1
	# 用重定向写 $TMP，postgres 用户不必对 0700 charm:charm 的备份目录有写权限。
	sudo -u postgres pg_dump --dbname="$dbname" --format=custom --no-owner >"$TMP"
}

echo "charm-backup: dumping to $FILE"
if [[ -n "${BACKUP_DATABASE_URL:-}" ]]; then
	pg_dump --dbname="$BACKUP_DATABASE_URL" --format=custom --no-owner --file="$TMP"
elif [[ "$(id -u)" -eq 0 && "${CHARM_BACKUP_USE_POSTGRES:-1}" != "0" ]] && dump_local_as_postgres "$DATABASE_URL"; then
	:
else
	pg_dump --dbname="$DATABASE_URL" --format=custom --no-owner --file="$TMP"
fi

# A dump that cannot be listed is not a backup. Check before publishing the name.
if ! pg_restore --list "$TMP" >/dev/null 2>&1; then
	echo "charm-backup: 生成的归档无法读取，已丢弃" >&2
	exit 1
fi

mv "$TMP" "$FILE"
chmod 600 "$FILE"

# root 跑出来的备份改回目标目录属主（通常是 charm:charm），watchdog 以 charm 身份才读得到。
if [[ "$(id -u)" -eq 0 ]]; then
	dest_owner="$(stat -c '%u:%g' "$DEST" 2>/dev/null || true)"
	if [[ -n "$dest_owner" ]]; then
		chown "$dest_owner" "$FILE"
	fi
fi

# 只在当前用户拥有目标目录（或以 root 定时备份）时清理，避免动到别人的文件。
if [[ -O "$DEST" || "$(id -u)" -eq 0 ]]; then
	find "$DEST" -maxdepth 1 -name 'charm-*.dump' -type f -mtime "+$KEEP_DAYS" -print -delete
fi

echo "charm-backup: 完成 $(du -h "$FILE" | cut -f1) $FILE"
