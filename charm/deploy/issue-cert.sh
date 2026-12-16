#!/usr/bin/env bash
# 用 Let's Encrypt 给 charm 子域名签正式证书，并切掉自签。
#
# 前置条件：DNS 的 A 记录必须已经生效（脚本会先查，不通就不折腾）。
# 用法：sudo bash issue-cert.sh <域名> [邮箱]
#
# 注意：在中国大陆的 ECS 上，80/443 绑域名还需要 ICP 备案。没备案时阿里云
# WAF 会直接返回 403（页面标题 "Non-compliance ICP Filing"），Let's Encrypt
# 的 webroot 校验必然失败。此时脚本会在 DNS 检查之后失败，那不是配置错误。
# 备案下来之前请用 IP 访问。
set -euo pipefail

DOMAIN="${1:?用法: sudo bash issue-cert.sh charm.example.com [email]}"
EMAIL="${2:-}"
CERT="/etc/letsencrypt/live/$DOMAIN/fullchain.pem"
CONF=/etc/nginx/conf.d/charm-web.conf

if [[ "$(id -u)" -ne 0 ]]; then
	echo "需要 root" >&2
	exit 1
fi

echo "== 检查 DNS"
resolved="$(getent hosts "$DOMAIN" 2>/dev/null | head -1 | awk '{print $1}')"
public_ip="$(curl -s --max-time 8 https://api.ipify.org 2>/dev/null || curl -s --max-time 8 ifconfig.me || true)"
echo "  $DOMAIN -> ${resolved:-未解析}"
echo "  本机公网 -> ${public_ip:-未知}"
if [[ -z "$resolved" ]]; then
	echo "!! DNS 还没生效，等几分钟再跑" >&2
	exit 1
fi
if [[ -n "$public_ip" && "$resolved" != "$public_ip" ]]; then
	echo "!! 域名指向 $resolved，但本机是 $public_ip；证书会签失败" >&2
	exit 1
fi

echo "== 申请证书"
certbot_args=(certonly --webroot -w /var/www/certbot -d "$DOMAIN" --non-interactive --agree-tos --keep-until-expiring)
if [[ -n "$EMAIL" ]]; then
	certbot_args+=(--email "$EMAIL")
else
	certbot_args+=(--register-unsafely-without-email)
fi
certbot "${certbot_args[@]}"

echo "== 切换 nginx 到正式证书"
cp -a "$CONF" "$CONF.bak.$(date +%s)"
sed -i -e "s|ssl_certificate .*;|ssl_certificate     $CERT;|" \
       -e "s|ssl_certificate_key .*;|ssl_certificate_key /etc/letsencrypt/live/$DOMAIN/privkey.pem;|" \
       -e "s|server_name .*;|server_name $DOMAIN;|" "$CONF"

if nginx -t 2>/tmp/ngerr; then
	systemctl reload nginx
	echo "已切换并 reload"
else
	echo "!! nginx 校验失败，未重载：" >&2
	cat /tmp/ngerr >&2
	exit 1
fi

echo "== 配置自动续期与 reload hook"
install -d -m 755 /etc/letsencrypt/renewal-hooks/deploy
cat >/etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh <<'EOF'
#!/bin/sh
systemctl reload nginx
EOF
chmod 755 /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh
systemctl enable --now certbot-renew.timer >/dev/null 2>&1 || true

echo "== 验证"
curl -fsS --max-time 10 "https://$DOMAIN/" -o /dev/null && echo "  https://$DOMAIN/ 可访问"
curl -s --max-time 10 "https://$DOMAIN/v1/me" | head -c 120 || true
echo
echo "证书自动续期：systemctl list-timers | grep certbot"
