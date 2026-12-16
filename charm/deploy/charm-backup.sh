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
TENANT_DIR="${CHARM_TENANT_DIR:-/etc/charm/tenants}"

EXPLICIT_URL=""
if [[ -n "${BACKUP_DATABASE_URL:-}" || -n "${DATABASE_URL:-}" ]]; then
	EXPLICIT_URL="1"
fi

# 收集要备份的 DATABASE_URL 列表：
#   - 显式传入 BACKUP_DATABASE_URL / DATABASE_URL 时只备这一个（单库调用 & 单元测试）；
#   - 否则从 /etc/charm/tenants/*.env（多租户全部独立库）与 /etc/charm/charm.env 汇总去重。
declare -a TARGET_URLS=()
add_url() {
	local u="$1"
	[[ -n "$u" ]] || return 0
	local existing
	for existing in "${TARGET_URLS[@]+"${TARGET_URLS[@]}"}"; do
		[[ "$existing" == "$u" ]] && return 0
	done
	TARGET_URLS+=("$u")
}

if [[ -n "${BACKUP_DATABASE_URL:-}" ]]; then
	add_url "$BACKUP_DATABASE_URL"
elif [[ -n "${DATABASE_URL:-}" ]]; then
	add_url "$DATABASE_URL"
else
	if [[ -d "$TENANT_DIR" ]]; then
		shopt -s nullglob
		for tf in "$TENANT_DIR"/*.env; do
			[[ -r "$tf" ]] || continue
			u="$(grep -E '^DATABASE_URL=' "$tf" | head -1 | cut -d= -f2- | tr -d '\r"' | tr -d "'")"
			add_url "$u"
		done
		shopt -u nullglob
	fi
	if [[ -r /etc/charm/charm.env ]]; then
		u="$(grep -E '^DATABASE_URL=' /etc/charm/charm.env | head -1 | cut -d= -f2- | tr -d '\r"' | tr -d "'")"
		add_url "$u"
	fi
fi

if [[ "${#TARGET_URLS[@]}" -eq 0 ]]; then
	echo "charm-backup: DATABASE_URL 未设置，也没有可读的 /etc/charm/charm.env" >&2
	exit 1
fi

mkdir -p "$DEST"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
CURRENT_TMP=""

cleanup() {
	if [[ -n "$CURRENT_TMP" ]]; then
		rm -f "$CURRENT_TMP"
	fi
}
trap cleanup EXIT

extract_dbname() {
	local url="$1"
	local no_query="${url%%\?*}"
	local after_scheme="${no_query#*://}"
	local dbname="${after_scheme#*/}"
	if [[ -z "$dbname" || "$dbname" == "$after_scheme" ]]; then
		echo ""
	else
		echo "$dbname"
	fi
}

# 生产库开了 FORCE ROW LEVEL SECURITY，应用角色（charm）刻意不带 BYPASSRLS：
# 直接用应用角色跑 pg_dump 会被 RLS 策略拒掉（带 --enable-row-security 则会导出空表）。
# 正确做法是由 root 通过本地 peer 身份以 postgres 导出（不把 BYPASSRLS 凭据写进应用可读的 env），
# 或由调用方显式传 BACKUP_DATABASE_URL（托管/远程库场景）。
dump_local_as_postgres() {
	local url="$1"
	local tmp="$2"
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
	# 用重定向写 $tmp，postgres 用户不必对 0700 charm:charm 的备份目录有写权限。
	sudo -u postgres pg_dump --dbname="$dbname" --format=custom --no-owner >"$tmp"
}

dump_one() {
	local url="$1"
	local dbname
	dbname="$(extract_dbname "$url")"
	local file
	if [[ -n "$EXPLICIT_URL" || "$dbname" == "charm" || -z "$dbname" ]]; then
		file="$DEST/charm-$STAMP.dump"
	else
		file="$DEST/charm-$dbname-$STAMP.dump"
	fi
	local tmp="$file.partial"
	CURRENT_TMP="$tmp"

	echo "charm-backup: dumping to $file"
	if [[ -n "${BACKUP_DATABASE_URL:-}" ]]; then
		pg_dump --dbname="$url" --format=custom --no-owner --file="$tmp"
	elif [[ "$(id -u)" -eq 0 && "${CHARM_BACKUP_USE_POSTGRES:-1}" != "0" ]] && dump_local_as_postgres "$url" "$tmp"; then
		:
	else
		pg_dump --dbname="$url" --format=custom --no-owner --file="$tmp"
	fi

	# A dump that cannot be listed is not a backup. Check before publishing the name.
	if ! pg_restore --list "$tmp" >/dev/null 2>&1; then
		echo "charm-backup: 生成的归档无法读取，已丢弃" >&2
		exit 1
	fi

	mv "$tmp" "$file"
	CURRENT_TMP=""
	chmod 600 "$file"

	# root 跑出来的备份改回目标目录属主（通常是 charm:charm），watchdog 以 charm 身份才读得到。
	if [[ "$(id -u)" -eq 0 ]]; then
		local dest_owner
		dest_owner="$(stat -c '%u:%g' "$DEST" 2>/dev/null || true)"
		if [[ -n "$dest_owner" ]]; then
			chown "$dest_owner" "$file"
		fi
	fi

	echo "charm-backup: 完成 $(du -h "$file" | cut -f1) $file"
}

for url in "${TARGET_URLS[@]}"; do
	dump_one "$url"
done

# 只在当前用户拥有目标目录（或以 root 定时备份）时清理，避免动到别人的文件。
if [[ -O "$DEST" || "$(id -u)" -eq 0 ]]; then
	find "$DEST" -maxdepth 1 -name 'charm-*.dump' -type f -mtime "+$KEEP_DAYS" -print -delete
fi
