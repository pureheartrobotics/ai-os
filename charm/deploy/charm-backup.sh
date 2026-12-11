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

if [[ -z "${DATABASE_URL:-}" ]]; then
	if [[ -r /etc/charm/charm.env ]]; then
		# shellcheck disable=SC1091
		set -a
		. /etc/charm/charm.env
		set +a
	fi
fi

if [[ -z "${DATABASE_URL:-}" ]]; then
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

echo "charm-backup: dumping to $FILE"
pg_dump --dbname="$DATABASE_URL" --format=custom --no-owner --file="$TMP"

# A dump that cannot be listed is not a backup. Check before publishing the name.
if ! pg_restore --list "$TMP" >/dev/null 2>&1; then
	echo "charm-backup: 生成的归档无法读取，已丢弃" >&2
	exit 1
fi

mv "$TMP" "$FILE"
chmod 600 "$FILE"

# 只在当前用户拥有目标目录时清理，避免动到别人的文件。
if [[ -O "$DEST" ]]; then
	find "$DEST" -maxdepth 1 -name 'charm-*.dump' -type f -mtime "+$KEEP_DAYS" -print -delete
fi

echo "charm-backup: 完成 $(du -h "$FILE" | cut -f1) $FILE"
