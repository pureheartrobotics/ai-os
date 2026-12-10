#!/usr/bin/env bash
# Charm 自托管引导脚本（幂等，可重复跑）
#
# 用法（在目标机器上，用 sudo）：
#   sudo DOMAIN=charm.example.com ./bootstrap.sh /path/to/charm-source.tar.gz
#
# 不带 DOMAIN 时只装应用与数据库、不配 Caddy 站点（适合先用 IP 自测）。
#
# 脚本只做三件事：装依赖、建库、装服务。密钥一律不生成也不打印——
# DEEPSEEK_API_KEY 由人填进 /etc/charm/charm.env，脚本只在缺失时提示。
set -euo pipefail

SRC_TAR="${1:-}"
DOMAIN="${DOMAIN:-}"
APP_DIR=/opt/charm
ENV_FILE=/etc/charm/charm.env
SERVICE_USER=charm

say() { printf '\n== %s\n' "$*"; }
warn() { printf '!! %s\n' "$*" >&2; }

if [[ "$(id -u)" -ne 0 ]]; then
	echo "请用 sudo 运行" >&2
	exit 1
fi

# ---------- 1. 系统依赖 ----------
say "系统依赖"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq nodejs postgresql caddy tar rsync

NODE_MAJOR="$(node -v | sed 's/^v\([0-9]*\).*/\1/')"
if [[ "${NODE_MAJOR:-0}" -lt 20 ]]; then
	warn "Node 版本是 $(node -v)，需要 ≥ 20。请先装 NodeSource 源再重跑本脚本。"
	exit 1
fi
echo "node $(node -v)"

# ---------- 2. 服务账号 ----------
say "服务账号"
if ! id "$SERVICE_USER" >/dev/null 2>&1; then
	useradd --system --create-home --shell /usr/sbin/nologin "$SERVICE_USER"
	echo "已创建用户 $SERVICE_USER"
else
	echo "用户 $SERVICE_USER 已存在"
fi

# ---------- 3. 数据库 ----------
say "数据库"
DB_PASSWORD_FILE=/etc/charm/db-password
install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 750 /etc/charm

if sudo -u postgres psql -tAc "select 1 from pg_roles where rolname='$SERVICE_USER'" | grep -q 1; then
	echo "角色 $SERVICE_USER 已存在（不重置密码）"
else
	# 密码只写进 600 的文件，不出现在 ps 或 shell 历史里。
	umask 077
	head -c 24 /dev/urandom | base64 | tr -d '/+=' >"$DB_PASSWORD_FILE"
	umask 022
	sudo -u postgres psql -q -c "create role $SERVICE_USER login password '$(cat "$DB_PASSWORD_FILE")'"
	echo "已创建角色 $SERVICE_USER"
fi
chown "$SERVICE_USER:$SERVICE_USER" "$DB_PASSWORD_FILE"
chmod 600 "$DB_PASSWORD_FILE"

if sudo -u postgres psql -tAc "select 1 from pg_database where datname='charm'" | grep -q 1; then
	echo "数据库 charm 已存在"
else
	sudo -u postgres createdb -O "$SERVICE_USER" charm
	echo "已创建数据库 charm"
fi

# ---------- 4. 源代码 ----------
say "源代码"
if [[ -n "$SRC_TAR" ]]; then
	if [[ ! -f "$SRC_TAR" ]]; then
		warn "找不到 $SRC_TAR"
		exit 1
	fi
	install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 755 "$APP_DIR"
	# 解包到临时目录再同步，避免覆盖掉机器上的 .env 之类。
	TMP="$(mktemp -d)"
	tar -xzf "$SRC_TAR" -C "$TMP"
	SRC_ROOT="$(find "$TMP" -maxdepth 1 -mindepth 1 -type d | head -1)"
	if [[ -z "$SRC_ROOT" ]]; then
		warn "$SRC_TAR 里没有目录"
		rm -rf "$TMP"
		exit 1
	fi

	# 两种打包形状都要能吃下，否则装完路径是错的：
	#   A) tar czf x.tar.gz <repo>/        → 顶层是仓库根，含 charm/
	#   B) tar czf x.tar.gz charm          → 顶层就是 charm 本身
	# 判据是顶层里有没有 charm/app。
	if [[ -d "$SRC_ROOT/charm/app" ]]; then
		PACK_LAYOUT="repo-root"
		rsync -a --delete "$SRC_ROOT"/ "$APP_DIR"/
	elif [[ -d "$SRC_ROOT/app" ]]; then
		PACK_LAYOUT="charm-dir"
		rsync -a --delete "$SRC_ROOT"/ "$APP_DIR/charm"/
	else
		warn "$SRC_TAR 里既没有 charm/app 也没有 app，认不出打包结构"
		rm -rf "$TMP"
		exit 1
	fi
	rm -rf "$TMP"
	chown -R "$SERVICE_USER:$SERVICE_USER" "$APP_DIR"
	echo "已解包到 $APP_DIR（$PACK_LAYOUT）"
else
	echo "未提供 tar，跳过解包（假定 $APP_DIR 已有代码）"
fi

if [[ ! -d "$APP_DIR/charm/app" ]]; then
	warn "$APP_DIR/charm/app 不存在，代码没铺好"
	exit 1
fi

say "安装 Node 依赖"
sudo -u "$SERVICE_USER" bash -c "cd '$APP_DIR/charm/app' && npm ci --omit=dev --silent"
sudo -u "$SERVICE_USER" bash -c "cd '$APP_DIR/charm/voice-gateway' && npm ci --omit=dev --silent"
echo "依赖就绪"

# ---------- 5. 环境变量 ----------
say "环境变量"
if [[ -f "$ENV_FILE" ]]; then
	echo "$ENV_FILE 已存在，保留不动"
else
	umask 077
	cat >"$ENV_FILE" <<EOF
DATABASE_URL=postgresql://$SERVICE_USER:$(cat "$DB_PASSWORD_FILE")@127.0.0.1:5432/charm
CHARM_INTERNAL_TOKEN=$(head -c 32 /dev/urandom | base64 | tr -d '/+=')
CHARM_OWNER_TOKEN=$(head -c 32 /dev/urandom | base64 | tr -d '/+=')
CHARM_TZ_OFFSET_MINUTES=480
# 必填：到 https://platform.deepseek.com 申请后填这里，不要贴进聊天
DEEPSEEK_API_KEY=
EOF
	umask 022
	chown "$SERVICE_USER:$SERVICE_USER" "$ENV_FILE"
	chmod 600 "$ENV_FILE"
	echo "已生成 $ENV_FILE（DATABASE_URL、内部口令、所有者令牌已填好）"
	echo "**还差 DEEPSEEK_API_KEY，请手工填入后重启服务**"
fi

# ---------- 6. systemd ----------
say "systemd"
install -m 644 "$APP_DIR/charm/deploy/charm-server.service" /etc/systemd/system/
install -m 644 "$APP_DIR/charm/deploy/charm-gateway.service" /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now charm-server >/dev/null
systemctl enable --now charm-gateway >/dev/null
sleep 1

for unit in charm-server charm-gateway; do
	if systemctl is-active --quiet "$unit"; then
		echo "$unit: 运行中"
	else
		warn "$unit 没起来，看日志：journalctl -u $unit -n 40 --no-pager"
	fi
done

say "健康检查"
if curl -fsS --max-time 5 http://127.0.0.1:8787/health >/dev/null; then
	echo "charm-server /health OK"
else
	warn "charm-server /health 失败"
fi
if curl -fsS --max-time 5 http://127.0.0.1:8790/health >/dev/null; then
	echo "voice-gateway /health OK"
else
	warn "voice-gateway /health 失败"
fi

# ---------- 7. Caddy ----------
if [[ -n "$DOMAIN" ]]; then
	say "Caddy（$DOMAIN）"
	install -d -m 755 /var/log/caddy
	chown caddy:caddy /var/log/caddy 2>/dev/null || true
	sed "s/<你的域名>/$DOMAIN/" "$APP_DIR/charm/deploy/Caddyfile" >/etc/caddy/Caddyfile
	if caddy validate --config /etc/caddy/Caddyfile 2>/dev/null; then
		echo "Caddyfile 校验通过"
		systemctl reload caddy || systemctl restart caddy
		echo "证书申请中，几十秒后试：curl -I https://$DOMAIN/"
	else
		warn "Caddyfile 校验失败，未重载。原文件保留在 /etc/caddy/Caddyfile"
	fi
else
	say "跳过 Caddy"
	echo "未提供 DOMAIN。先用 IP 在本机验证，见 README 第 0 节（备案/安全组）。"
fi

# ---------- 8. 备份 ----------
say "备份"
install -m 755 "$APP_DIR/charm/deploy/charm-backup.sh" /usr/local/bin/charm-backup
install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 700 /var/backups/charm
if ! crontab -u "$SERVICE_USER" -l 2>/dev/null | grep -q charm-backup; then
	( crontab -u "$SERVICE_USER" -l 2>/dev/null; \
	  echo "20 3 * * * /usr/local/bin/charm-backup /var/backups/charm >> /var/log/charm-backup.log 2>&1" ) \
	  | crontab -u "$SERVICE_USER" -
	echo "已加每日 03:20 备份任务"
else
	echo "备份任务已存在"
fi

say "完成"
OWNER_HINT=""
if [[ -f "$ENV_FILE" ]]; then
	OWNER_HINT="  - 复制所有者令牌：      sudo grep CHARM_OWNER_TOKEN $ENV_FILE   （网页设置里粘贴）"
fi
cat <<EOF

下一步：
  1. 填 DEEPSEEK_API_KEY：  sudo nano $ENV_FILE
  2. 重启：                sudo systemctl restart charm-server charm-gateway
  3. 看状态：              systemctl status charm-server --no-pager
  4. 看指标：              journalctl -u charm-server | grep 'metrics {'
$OWNER_HINT
没做（脚本故意不碰）：
  - 安全组/防火墙：需在云控制台放行 80/443
  - 域名备案：大陆地域必须
  - 任何密钥的填写
EOF
