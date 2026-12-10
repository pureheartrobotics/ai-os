#!/usr/bin/env bash
# 配置 Charm 的邮件（读 + 发）。
#
# 用法：sudo bash setup-mail.sh
#
# 密码在这里输入，不回显、不进 shell 历史、不经过任何聊天窗口。
#
# 关于「应用专用密码」：Gmail / QQ / 163 都不能用登录密码，必须单独生成一个。
#   Gmail：Google 账号 → 安全性 → 两步验证 → 应用专用密码
#   QQ邮箱：设置 → 账号 → POP3/IMAP/SMTP → 生成授权码
#   163邮箱：设置 → POP3/SMTP/IMAP → 开启并获取授权码
set -euo pipefail

ENV_FILE=/etc/charm/charm.env
SERVICE_USER=charm

if [[ "$(id -u)" -ne 0 ]]; then
	echo "需要 root：sudo bash $0" >&2
	exit 1
fi
[[ -f "$ENV_FILE" ]] || { echo "找不到 $ENV_FILE" >&2; exit 1; }

echo "=== Charm 邮件配置 ==="
echo

# ---------- 1. 邮箱地址 ----------
printf '邮箱地址（例如 you@gmail.com）：'
IFS= read -r EMAIL
EMAIL="$(printf '%s' "$EMAIL" | tr -d ' \r\n' | tr 'A-Z' 'a-z')"
if [[ ! "$EMAIL" =~ ^[^@]+@[^@]+\.[A-Za-z]{2,}$ ]]; then
	echo "地址格式不对：$EMAIL" >&2
	exit 1
fi

DOMAIN="${EMAIL##*@}"
case "$DOMAIN" in
gmail.com|googlemail.com)
	IMAP_HOST=imap.gmail.com; SMTP_HOST=smtp.gmail.com; SMTP_PORT=465
	HINT="Gmail 需要「应用专用密码」，不是账号密码"
	;;
qq.com)
	IMAP_HOST=imap.qq.com; SMTP_HOST=smtp.qq.com; SMTP_PORT=465
	HINT="QQ 邮箱需要「授权码」，在 设置 → 账号 → POP3/IMAP/SMTP 生成"
	;;
163.com|126.com)
	IMAP_HOST=imap.163.com; SMTP_HOST=smtp.163.com; SMTP_PORT=465
	HINT="163/126 需要「授权码」，在 设置 → POP3/SMTP/IMAP 获取"
	;;
outlook.com|hotmail.com|live.com|msn.com)
	IMAP_HOST=outlook.office365.com; SMTP_HOST=smtp.office365.com; SMTP_PORT=587
	HINT="Outlook 需要应用密码（如果开了两步验证）"
	;;
icloud.com)
	IMAP_HOST=imap.mail.me.com; SMTP_HOST=smtp.mail.me.com; SMTP_PORT=587
	HINT="iCloud 需要 App 专用密码"
	;;
*)
	IMAP_HOST="imap.$DOMAIN"; SMTP_HOST="smtp.$DOMAIN"; SMTP_PORT=465
	HINT="未识别的服务商，按 imap./smtp.$DOMAIN 尝试；不对的话可以手工指定 MAIL_IMAP_HOST"
	;;
esac

echo "  服务商: $DOMAIN"
echo "  IMAP:   $IMAP_HOST"
echo "  SMTP:   $SMTP_HOST:$SMTP_PORT"
echo "  提示:   $HINT"
echo

# ---------- 2. 密码 ----------
printf '应用专用密码 / 授权码（输入不回显）：'
IFS= read -rs PASSWORD
echo
PASSWORD="$(printf '%s' "$PASSWORD" | tr -d ' \r\n')"
if [[ -z "$PASSWORD" ]]; then
	echo "密码为空" >&2
	exit 1
fi
# Gmail 的应用专用密码显示成 "abcd efgh ijkl mnop"，粘贴时可能带空格
if [[ "$PASSWORD" == *" "* ]]; then
	PASSWORD="${PASSWORD// /}"
	echo "  （已去掉空格）"
fi
echo

# ---------- 3. 先验证再写入 ----------
echo "=== 正在验证 IMAP（读）……"
node -e "
const { ImapFlow } = require('/opt/charm/charm/app/node_modules/imapflow');
(async () => {
  const c = new ImapFlow({
    host: process.argv[1], port: 993, secure: true,
    auth: { user: process.argv[2], pass: process.argv[3] },
    logger: false, connectionTimeout: 15000,
  });
  try {
    await c.connect();
    const lock = await c.getMailboxLock('INBOX');
    const total = c.mailbox.exists;
    lock.release();
    await c.logout();
    console.log('  IMAP 通过，收件箱 ' + total + ' 封');
  } catch (e) {
    console.log('  IMAP 失败: ' + e.message);
    process.exit(1);
  }
})();
" "$IMAP_HOST" "$EMAIL" "$PASSWORD" || {
	echo
	echo "IMAP 没通过，未写入配置。" >&2
	echo "常见原因：用了登录密码而不是应用专用密码、或服务商没开 IMAP。" >&2
	exit 1
}

echo "=== 正在验证 SMTP（发）……"
node -e "
const nodemailer = require('/opt/charm/charm/app/node_modules/nodemailer');
(async () => {
  const t = nodemailer.createTransport({
    host: process.argv[1], port: Number(process.argv[2]),
    secure: Number(process.argv[2]) === 465,
    auth: { user: process.argv[3], pass: process.argv[4] },
    connectionTimeout: 15000, greetingTimeout: 15000,
  });
  try {
    await t.verify();
    console.log('  SMTP 通过');
  } catch (e) {
    console.log('  SMTP 失败: ' + e.message);
    process.exit(1);
  }
})();
" "$SMTP_HOST" "$SMTP_PORT" "$EMAIL" "$PASSWORD" || {
	echo
	echo "SMTP 没通过，未写入配置。" >&2
	echo "读能用但发不能用，通常是服务商没开 SMTP 服务。" >&2
	exit 1
}

# ---------- 4. 写入 ----------
echo
echo "=== 写入配置"
umask 077
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT
# 保留原有非邮件配置，替换掉邮件相关的那几行
grep -vE '^[[:space:]]*(MAIL_|CHARM_MAIL_)' "$ENV_FILE" > "$TMP" || true
cat >> "$TMP" <<ENVEOF
MAIL_IMAP_USER=$EMAIL
MAIL_IMAP_HOST=$IMAP_HOST
MAIL_IMAP_PASSWORD=$PASSWORD
MAIL_SMTP_HOST=$SMTP_HOST
MAIL_SMTP_PORT=$SMTP_PORT
CHARM_MAIL_OWNER_EMAIL=$EMAIL
MAIL_ALLOW_MODEL=1
MAIL_ALLOW_SEND=1
ENVEOF
chown "$SERVICE_USER:$SERVICE_USER" "$TMP"
chmod 600 "$TMP"
mv "$TMP" "$ENV_FILE"
trap - EXIT
echo "  已写入 $ENV_FILE（密码不出现在输出里）"

# ---------- 5. 重启并验证 ----------
echo "=== 重启服务"
systemctl restart charm-server charm-gateway
sleep 4
for u in charm-server charm-gateway; do
	printf '  %-14s ' "$u"
	systemctl is-active "$u"
done

echo "=== 端到端验证"
TOKEN="$(grep -E '^CHARM_OWNER_TOKEN=' "$ENV_FILE" | cut -d= -f2-)"
curl -s --max-time 30 -H "Authorization: Bearer $TOKEN" \
	"http://127.0.0.1:8787/v1/me/mail" | head -c 300
echo
echo
echo "================ 完成 ================"
echo "现在可以这样用："
echo "  「帮我给 someone@example.com 发邮件，说明天会议改到三点」"
echo
echo "它会先拟好草稿等你确认（永远不会自己发出去）。"
echo "发信记录：select * from charm_mail_sent;"
