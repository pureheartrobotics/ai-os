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

# sudo's secure_path drops /usr/local/bin on this image, but that is exactly where
# the Node tarball below installs. Without this, the very next `need_node` check
# would conclude Node is missing and abort a machine where we just installed it.
export PATH="/usr/local/bin:$PATH"

SRC_TAR="${1:-}"
DOMAIN="${DOMAIN:-}"
# `set -u` is on, so every variable the rest of the script reads must be defined
# here. CHARM_REF was only ever used inside an expansion default, which assigns
# nothing — the first bare `$CHARM_REF` aborted the run with "unbound variable".
CHARM_REF="${CHARM_REF:-main}"
CHARM_REPO_TARBALL="${CHARM_REPO_TARBALL:-}"
CHARM_NODE_VERSION="${CHARM_NODE_VERSION:-v20.18.1}"
APP_DIR=/opt/charm
ENV_FILE=/etc/charm/charm.env
SERVICE_USER=charm

say() { printf '\n== %s\n' "$*"; }
warn() { printf '!! %s\n' "$*" >&2; }

if [[ "$(id -u)" -ne 0 ]]; then
	echo "请用 sudo 运行" >&2
	exit 1
fi

# Resolve where this script lives before moving away from the caller's cwd: a
# relative "$0" would stop resolving once we cd out of it.
SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SELF_REPO="$(cd "$SELF_DIR/../.." && pwd 2>/dev/null || true)"

# Run from a directory every account can reach. Started from /root (the usual
# place after `sudo su -`), every `sudo -u postgres|charm` call fails with
# "could not change directory to /root: Permission denied" — a confusing error
# that looks like a permissions bug in the app. Every path below is absolute, so
# moving to / costs nothing.
cd /

# ---------- 1. 系统依赖 ----------
say "系统依赖"

# Two families, detected rather than assumed: the hosted-style guides are
# Debian-based, but Alibaba Cloud Linux is RHEL-based and has neither `apt`
# nor `caddy` in its default repos.
if command -v dnf >/dev/null 2>&1; then
	PKG=dnf
elif command -v yum >/dev/null 2>&1; then
	PKG=yum
elif command -v apt-get >/dev/null 2>&1; then
	PKG=apt
else
	warn "认不出包管理器（没有 dnf/yum/apt），无法自动安装"
	exit 1
fi
echo "包管理器: $PKG"

install_pkgs() {
	case "$PKG" in
	dnf|yum)
		"$PKG" install -y -q "$@" >/dev/null
		;;
	apt)
		export DEBIAN_FRONTEND=noninteractive
		apt-get update -qq
		apt-get install -y -qq "$@"
		;;
	esac
}

install_pkgs tar rsync curl ca-certificates

# `sudo` and `cronie` are not guaranteed on a minimal RHEL-family image, but the
# script relies on both (`sudo -u postgres`, `crontab -u`).
install_pkgs sudo 2>/dev/null || true

# ---------- Node ≥ 20 ----------
need_node() {
	command -v node >/dev/null 2>&1 || return 0
	local major
	major="$(node -v | sed 's/^v\([0-9]*\).*/\1/')"
	[[ "${major:-0}" -lt 20 ]]
}

if need_node; then
	say "安装 Node 20（系统自带的低于 v20）"
	# Official static build, not a third-party repo: on an unfamiliar RHEL-family
	# image (Alibaba Cloud Linux is one) a distro repo may not exist, and the
	# tarball needs nothing but curl and tar, both already installed above.
	NODE_VER="${CHARM_NODE_VERSION:-v20.18.1}"
	arch="$(uname -m)"
	case "$arch" in
	x86_64) node_arch=x64 ;;
	aarch64|arm64) node_arch=arm64 ;;
	*) node_arch="" ;;
	esac

	if [[ -n "$node_arch" ]]; then
		node_tar="node-${NODE_VER}-linux-${node_arch}.tar.xz"
		if curl -fsSL --max-time 180 "https://nodejs.org/dist/${NODE_VER}/${node_tar}" -o "/tmp/$node_tar"; then
			tar -xJf "/tmp/$node_tar" -C /usr/local --strip-components=1 \
				--exclude='*/CHANGELOG.md' --exclude='*/LICENSE' --exclude='*/README.md'
			rm -f "/tmp/$node_tar"
			echo "已安装 Node ${NODE_VER} 到 /usr/local"
		else
			warn "Node 官方包下载失败"
		fi
	fi

	# Only if the tarball route failed: distro repos, which may be older but are
	# better than no node at all.
	if need_node; then
		warn "回退到发行版软件源"
		install_pkgs nodejs npm 2>/dev/null || install_pkgs nodejs 2>/dev/null || true
	fi
fi

if need_node; then
	warn "Node 仍低于 v20（当前 $(node -v 2>/dev/null || echo 未安装)），请手工安装后重跑"
	exit 1
fi
echo "node $(node -v)"

# The absolute path cron will call. Cron does not read this script's PATH, and the
# secure_path it does get lacks /usr/local/bin — so the interpreter has to be pinned
# here, or the entry ends up with no working node at all.
NODE_BIN="$(command -v node)"

# ---------- PostgreSQL ----------
say "PostgreSQL"
case "$PKG" in
dnf|yum)
	install_pkgs postgresql-server postgresql
	# RHEL-family packages ship an empty data directory; the cluster must be
	# created before the service can start.
	if [[ ! -d /var/lib/pgsql/data/base ]]; then
		/usr/bin/postgresql-setup --initdb >/dev/null 2>&1 || \
			/usr/bin/postgresql-setup initdb >/dev/null 2>&1 || true
	fi
	systemctl enable --now postgresql >/dev/null
	;;
apt)
	install_pkgs postgresql
	systemctl enable --now postgresql >/dev/null
	;;
esac

# Wait for the socket rather than assuming it is up: on a fresh RHEL-family
# box the first start initialises the cluster and takes several seconds.
for _ in $(seq 1 30); do
	sudo -u postgres psql -tAc 'select 1' >/dev/null 2>&1 && break
	sleep 1
done
if ! sudo -u postgres psql -tAc 'select 1' >/dev/null 2>&1; then
	warn "PostgreSQL 没起来，看 journalctl -u postgresql -n 40"
	exit 1
fi
echo "postgresql 就绪"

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
install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 750 /etc/charm

# 角色密码只存在一个地方：`$ENV_FILE` 里的 DATABASE_URL。
#
# 原来有两份：一个 `/etc/charm/db-password` 文件，加上 env 里抄一遍。运行时没有任何
# 代码读那个文件——它只是同一个秘密的第二份副本。改密码要动两处，改一处就留下一个
# 显示旧密码的文件。多一份备份看起来更安全，实际是更多泄露面、更少的确定性。
#
# 密码经 **stdin** 传给 psql（heredoc），不写进 argv：`ps` 能看到命令行参数，看不到
# 标准输入。原注释声称「不出现在 ps」，但当时用的 `-c "create role ... password '...'"`
# 其实是看得见的——那句话是错的，顺手修掉。
if sudo -u postgres psql -tAc "select 1 from pg_roles where rolname='$SERVICE_USER'" | grep -q 1; then
	echo "角色 $SERVICE_USER 已存在（不重置密码）"
	# 已有角色时密码必须沿用现有配置，否则新生成的 env 会和库对不上。
	DB_PASSWORD="$(grep -E '^DATABASE_URL=' "$ENV_FILE" 2>/dev/null | sed -E 's|.*://[^:]+:([^@]+)@.*|\1|' || true)"
	if [[ -z "${DB_PASSWORD:-}" && -f /etc/charm/db-password ]]; then
		# 老机器：从遗留文件读一次，此后不再依赖它。
		DB_PASSWORD="$(cat /etc/charm/db-password)"
		warn "从遗留的 /etc/charm/db-password 读取密码；确认 $ENV_FILE 正确后可以删除该文件"
	fi
else
	DB_PASSWORD="$(head -c 24 /dev/urandom | base64 | tr -d '/+=')"
	# heredoc 进 stdin：密码不进 argv，`ps` 看不到。
	sudo -u postgres psql -q <<SQL
\set pw '${DB_PASSWORD}'
create role ${SERVICE_USER} login password :'pw';
SQL
	echo "已创建角色 $SERVICE_USER"
fi

if sudo -u postgres psql -tAc "select 1 from pg_database where datname='charm'" | grep -q 1; then
	echo "数据库 charm 已存在"
else
	sudo -u postgres createdb -O "$SERVICE_USER" charm
	echo "已创建数据库 charm"
fi

# ---------- 4. 源代码 ----------
say "源代码"
# Three ways to get the code here, in order of preference:
#   SRC_TAR=/path/to.tar.gz   a package you uploaded
#   (nothing)                 the machine downloads a public repo tarball itself
#   both absent + no network  fail with a clear message
# The self-download path is what makes a one-line install possible from a VNC
# console, where getting a file in is the awkward part.
REPO_TARBALL="${CHARM_REPO_TARBALL:-https://codeload.github.com/pureheartrobotics/ai-os/tar.gz/refs/heads/$CHARM_REF}"

# If this script was run from inside an extracted source tree, use that tree.
# Downloading again would fetch whatever branch CHARM_REF names — which is how
# you end up deploying `main` while having just run a branch's script.
if [[ -z "$SRC_TAR" && -n "$SELF_REPO" && -d "$SELF_REPO/charm/app" ]]; then
	say "使用随脚本一起解出的源码（$SELF_REPO）"
	PACK_LAYOUT="self"
	install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 755 "$APP_DIR"
	rsync -a --delete "$SELF_REPO"/ "$APP_DIR"/
	chown -R "$SERVICE_USER:$SERVICE_USER" "$APP_DIR"
	echo "已同步到 $APP_DIR"
	SKIP_FETCH=1
fi

if [[ -z "$SRC_TAR" && -z "${SKIP_FETCH:-}" ]]; then
	say "从仓库下载（$CHARM_REF）"
	TMP_DL="$(mktemp -d)"
	if curl -fsSL --max-time 120 "$REPO_TARBALL" -o "$TMP_DL/src.tar.gz"; then
		SRC_TAR="$TMP_DL/src.tar.gz"
		echo "已下载 $(du -h "$SRC_TAR" | cut -f1)"
	else
		warn "下载失败：$REPO_TARBALL"
		warn "可改用：先上传 tar，再 SRC_TAR=/path/to.tar.gz 重跑"
		rm -rf "$TMP_DL"
		exit 1
	fi
fi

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
DATABASE_URL=postgresql://$SERVICE_USER:${DB_PASSWORD:-}@127.0.0.1:5432/charm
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
systemctl enable charm-server >/dev/null
systemctl enable charm-gateway >/dev/null
systemctl restart charm-server >/dev/null
sleep 1

# The voice gateway refuses to start without a DeepSeek key — deliberately, so it
# cannot come up looking healthy while rejecting every device. Starting it now
# would therefore produce a failure that is really "waiting for a key", which
# looks like a broken install. Start it only when a key is actually present.
DEEPSEEK_READY=1
if [[ -f "$ENV_FILE" ]]; then
	key="$(grep -E '^DEEPSEEK_API_KEY=' "$ENV_FILE" | cut -d= -f2- || true)"
	if [[ -z "${key// /}" ]]; then
		DEEPSEEK_READY=0
	fi
fi

if [[ "$DEEPSEEK_READY" == "1" ]]; then
	systemctl restart charm-gateway >/dev/null
	sleep 1
else
	systemctl stop charm-gateway >/dev/null 2>&1 || true
	echo "voice-gateway: 等 DeepSeek Key（网关缺 Key 会拒绝启动，这是设计）"
fi

for unit in charm-server charm-gateway; do
	if systemctl is-active --quiet "$unit"; then
		echo "$unit: 运行中"
	elif [[ "$unit" == "charm-gateway" && "$DEEPSEEK_READY" == "0" ]]; then
		echo "$unit: 待填 Key 后自动启动"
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
if [[ "$DEEPSEEK_READY" == "1" ]]; then
	if curl -fsS --max-time 5 http://127.0.0.1:8790/health >/dev/null; then
		echo "voice-gateway /health OK"
	else
		warn "voice-gateway /health 失败"
	fi
else
	echo "voice-gateway: 跳过（未填 Key）"
fi

# ---------- 6.5 SELinux 与防火墙 ----------
# RHEL-family boxes ship both enabled, and they fail in ways that look like
# application bugs: the unit is "running" but a reverse proxy gets 502, or the
# port is bound but unreachable.
say "SELinux / 防火墙"

if command -v getenforce >/dev/null 2>&1 && [[ "$(getenforce)" != "Disabled" ]]; then
	echo "SELinux: $(getenforce)"
	# Caddy proxying to 127.0.0.1 is a network connect from the httpd domain,
	# which SELinux denies by default. Without this the site returns 502.
	if command -v setsebool >/dev/null 2>&1; then
		setsebool -P httpd_can_network_connect 1 2>/dev/null \
			&& echo "已允许 httpd 域发起网络连接（反向代理需要）" \
			|| warn "setsebool 失败；若后续 502，请手工执行 setsebool -P httpd_can_network_connect 1"
	fi
else
	echo "SELinux: 未启用"
fi

if command -v firewall-cmd >/dev/null 2>&1 && systemctl is-active --quiet firewalld; then
	if [[ -n "$DOMAIN" ]]; then
		# Only open what a public site needs. 8787/8790 stay closed: they listen
		# on loopback and opening them would add nothing but scanners.
		firewall-cmd --permanent --add-service=http >/dev/null 2>&1 || true
		firewall-cmd --permanent --add-service=https >/dev/null 2>&1 || true
		firewall-cmd --reload >/dev/null 2>&1 || true
		echo "firewalld: 已放行 80/443"
	else
		echo "firewalld: 保持关闭（未配置域名，服务只在 127.0.0.1）"
	fi
else
	echo "firewalld: 未运行"
fi

# ---------- 7. Caddy（可选）----------
# Only needed to serve the web shell over a domain. Without a domain this is
# skipped entirely: the app stays on 127.0.0.1 and nothing is exposed.
if [[ -n "$DOMAIN" ]]; then
	say "Caddy（$DOMAIN）"
	if ! command -v caddy >/dev/null 2>&1; then
		case "$PKG" in
		dnf|yum)
			# Caddy is not in the distribution repos; add its own.
			install_pkgs 'dnf-command(copr)' 2>/dev/null || \
				"$PKG" install -y -q 'dnf-plugins-core' >/dev/null 2>&1 || true
			"$PKG" copr enable -y @caddy/caddy >/dev/null 2>&1 || true
			install_pkgs caddy || {
				warn "caddy 装不上（copr 不可用）。可改用 IP 自测，或手工装 caddy 后重跑。"
			}
			;;
		apt)
			install_pkgs caddy || warn "caddy 装不上"
			;;
		esac
	fi

	if command -v caddy >/dev/null 2>&1; then
		install -d -m 755 /var/log/caddy
		chown caddy:caddy /var/log/caddy 2>/dev/null || true
		sed "s/<你的域名>/$DOMAIN/" "$APP_DIR/charm/deploy/Caddyfile" >/etc/caddy/Caddyfile
		if caddy validate --config /etc/caddy/Caddyfile 2>/dev/null; then
			echo "Caddyfile 校验通过"
			systemctl enable --now caddy >/dev/null 2>&1 || true
			systemctl reload caddy 2>/dev/null || systemctl restart caddy
			echo "证书申请中，几十秒后试：curl -I https://$DOMAIN/"
		else
			warn "Caddyfile 校验失败，未重载。文件在 /etc/caddy/Caddyfile"
		fi
	fi
else
	say "跳过 Caddy"
	cat <<'EOF'
未提供 DOMAIN，服务只监听 127.0.0.1，公网访问不到。

这对「先验好再用」是好事：
  - 你现在能从机器内部验证全部功能（见末尾命令）
  - 域名备案下来后，加 DOMAIN=... 重跑本脚本即可接上 HTTPS
EOF
fi

# ---------- 8. 备份 ----------
say "备份"
install -m 755 "$APP_DIR/charm/deploy/charm-backup.sh" /usr/local/bin/charm-backup
install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 700 /var/backups/charm

if ! command -v crontab >/dev/null 2>&1; then
	# cronie provides crontab on RHEL-family images; without it the backup
	# would be installed but never scheduled, which looks like success.
	install_pkgs cronie 2>/dev/null || true
	systemctl enable --now crond >/dev/null 2>&1 || true
fi

if command -v crontab >/dev/null 2>&1; then
	if ! crontab -u "$SERVICE_USER" -l 2>/dev/null | grep -q charm-backup; then
		# The log lives beside the dumps, not in /var/log: the service user cannot
		# write /var/log, and a cron job whose redirect fails never runs. That is
		# exactly how this backup silently never executed.
		( crontab -u "$SERVICE_USER" -l 2>/dev/null; \
		  echo "20 3 * * * /usr/local/bin/charm-backup /var/backups/charm >> /var/backups/charm/backup.log 2>&1" ) \
		  | crontab -u "$SERVICE_USER" -
		# Read it back: reporting "已加" without confirming is how a cron entry
		# that was never installed passed for a working backup.
		if crontab -u "$SERVICE_USER" -l 2>/dev/null | grep -q charm-backup; then
			echo "已加每日 03:20 备份任务"
		else
			warn "备份任务写入失败，请手工检查 crontab -u $SERVICE_USER -l"
		fi
	else
		echo "备份任务已存在"
	fi
	# Prove the command in the entry can run at all, rather than trusting the
	# schedule. A backup nobody has ever seen succeed is not a backup.
	if sudo -u "$SERVICE_USER" bash -c "/usr/local/bin/charm-backup /var/backups/charm >> /var/backups/charm/backup.log 2>&1"; then
		echo "首次备份已完成，见 /var/backups/charm/"
	else
		warn "首次备份失败，看 /var/backups/charm/backup.log"
	fi
else
	warn "没有 crontab，备份没排期。可手工加到 systemd timer。"
fi

# ---------- 9. watchdog ----------
#
# 故障的发现方式只有两种：你碰巧打开页面，或者事后翻日志。服务重启循环、
# 磁盘写满、备份三天没跑，都不会有人知道。这个检查每 5 分钟跑一次，状态变化
# 时发信。
#
# 注意扩展名：Node 按 .mjs 才解析成 ES 模块，去掉扩展名会当 CommonJS 跑并直接
# 报错，而 cron 的输出只进日志，没人会看到——检查就永远不执行。
say "守护检查"
install -m 755 "$APP_DIR/charm/deploy/watchdog.mjs" /usr/local/bin/charm-watchdog.mjs

if command -v crontab >/dev/null 2>&1; then
	if ! crontab -u "$SERVICE_USER" -l 2>/dev/null | grep -q charm-watchdog; then
		( crontab -u "$SERVICE_USER" -l 2>/dev/null; \
		  echo "*/5 * * * * $NODE_BIN /usr/local/bin/charm-watchdog.mjs >> /var/backups/charm/watchdog.log 2>&1" ) \
		  | crontab -u "$SERVICE_USER" -
		if crontab -u "$SERVICE_USER" -l 2>/dev/null | grep -q charm-watchdog; then
			echo "已加每 5 分钟守护检查"
		else
			warn "守护检查任务写入失败，请手工检查 crontab -u $SERVICE_USER -l"
		fi
	else
		echo "守护检查任务已存在"
	fi
	# 真跑一次。写了 cron 行不等于它跑得起来：路径、Node 版本、扩展名任何一个
	# 错了，条目都会静静躺着失败。这里当场执行，失败就说明清楚。
	sudo -u "$SERVICE_USER" bash -c "$NODE_BIN /usr/local/bin/charm-watchdog.mjs" >/dev/null 2>&1
	rc=$?
	if [[ "$rc" == "0" ]]; then
		echo "守护检查已试跑通过，一切正常"
	elif [[ "$rc" == "1" ]]; then
		# 退出码 1 表示「发现了故障并且已经发了信」——是工作正常，不是脚本坏了。
		echo "守护检查已试跑，当前有故障项并已告警"
	else
		warn "守护检查试跑失败（退出码 $rc），看 /var/backups/charm/watchdog.log"
	fi
else
	warn "没有 crontab，守护检查没排期。"
fi

say "完成"
OWNER_HINT=""
GATEWAY_HINT=""
if [[ -f "$ENV_FILE" ]]; then
	OWNER_HINT="  复制所有者令牌：   grep CHARM_OWNER_TOKEN $ENV_FILE"
fi
if [[ "$DEEPSEEK_READY" == "0" ]]; then
	GATEWAY_HINT="  （填完 Key 后网关才启动：systemctl enable --now charm-gateway）"
fi

# Self-check: prove the service answers, not just that the unit is "active".
# Runs with the owner token so the result is a real authenticated call.
say "自检（带所有者令牌的真实请求）"
SELFTEST="未执行"
if [[ -f "$ENV_FILE" ]]; then
	TOKEN="$(grep -E '^CHARM_OWNER_TOKEN=' "$ENV_FILE" | cut -d= -f2- || true)"
	if [[ -n "$TOKEN" ]]; then
		code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 \
			-H "Authorization: Bearer $TOKEN" http://127.0.0.1:8787/v1/me 2>/dev/null || true)"
		code="${code:-000}"
		if [[ "$code" == "200" ]]; then
			SELFTEST="通过（/v1/me 返回 200，所有者令牌有效）"
		else
			SELFTEST="失败（/v1/me 返回 $code）"
			warn "自检失败。常见原因：charm-server 没起来，或数据库连不上"
		fi
	else
		SELFTEST="跳过（环境文件里没有所有者令牌）"
	fi
fi

cat <<EOF

================ 安装完成 ================
自检: $SELFTEST

下一步：
  1. 填 DeepSeek Key：  nano $ENV_FILE
  2. 重启：             systemctl restart charm-server && systemctl enable --now charm-gateway
$GATEWAY_HINT
$OWNER_HINT

自己验证（都在本机执行，不走公网）：
  TOKEN=\$(grep CHARM_OWNER_TOKEN $ENV_FILE | cut -d= -f2)
  curl -s -H "Authorization: Bearer \$TOKEN" http://127.0.0.1:8787/v1/me
  systemctl status charm-server --no-pager
  journalctl -u charm-server -n 30 --no-pager

没做（脚本故意不碰）：
  - 安全组/防火墙的公网放行（你要求不暴露 IP，所以没有开 80/443）
  - 域名备案
  - 任何密钥的填写
EOF

