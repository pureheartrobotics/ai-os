#!/usr/bin/env bash
# 写入 DeepSeek API Key 并重启受影响的服务。
#
# 用法（交互，key 不会进 shell 历史）：
#   sudo bash set-deepseek-key.sh
#
# 用法（从标准输入，适合脚本）：
#   printf '%s' "$KEY" | sudo bash set-deepseek-key.sh -
#
# 为什么不让人手改文件：/etc/charm/charm.env 是 600 且由 charm 所有，用编辑器
# 写错一个字符（比如把 key 粘到了下一行）会让网关静默不启动。这个脚本会先校验
# 格式，再原子替换，最后验证网关真的起来了。
set -euo pipefail

ENV_FILE=/etc/charm/charm.env
SERVICE_USER=charm

if [[ "$(id -u)" -ne 0 ]]; then
	echo "需要 root：sudo bash $0" >&2
	exit 1
fi
[[ -f "$ENV_FILE" ]] || { echo "找不到 $ENV_FILE，先跑 bootstrap.sh" >&2; exit 1; }

KEY=""
if [[ "${1:-}" == "-" ]]; then
	# 从管道读，去掉首尾空白与可能的引号
	KEY="$(cat | tr -d '\r\n' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^["'\'']//' -e 's/["'\'']$//')"
else
	printf '粘贴 DeepSeek API Key（输入不回显）：'
	IFS= read -rs KEY
	echo
fi

if [[ -z "$KEY" ]]; then
	echo "没有输入内容" >&2
	exit 1
fi

# 只做形状校验，不去请求 DeepSeek：离线也能先存好。
if [[ ! "$KEY" =~ ^sk- ]]; then
	echo "看起来不是 DeepSeek 的 key（应以 sk- 开头，实际开头：${KEY:0:4}…）" >&2
	exit 1
fi
if [[ ${#KEY} -lt 20 ]]; then
	echo "key 太短（${#KEY} 字符），可能粘贴不完整" >&2
	exit 1
fi

# 原子替换：先写到临时文件，再整体换位。中途失败不会留下半截文件。
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT
grep -vE '^[[:space:]]*DEEPSEEK_API_KEY=' "$ENV_FILE" >"$TMP" || true
printf 'DEEPSEEK_API_KEY=%s\n' "$KEY" >>"$TMP"
chown "$SERVICE_USER:$SERVICE_USER" "$TMP"
chmod 600 "$TMP"
mv "$TMP" "$ENV_FILE"
trap - EXIT
echo "已写入 $ENV_FILE（未回显 key）"

echo "== 重启 charm-server"
systemctl restart charm-server
sleep 2

# 网关缺 key 会拒绝启动；现在有 key 了，启它并确认真的活着。
echo "== 启动 charm-gateway"
systemctl reset-failed charm-gateway 2>/dev/null || true
systemctl enable charm-gateway >/dev/null 2>&1 || true
systemctl restart charm-gateway
sleep 4

ok=1
for u in charm-server charm-gateway; do
	printf '%-15s ' "$u"
	if systemctl is-active --quiet "$u"; then
		echo "运行中"
	else
		echo "失败"
		ok=0
	fi
done

if [[ "$ok" == "0" ]]; then
	echo
	echo "!! 有服务没起来，看日志：" >&2
	journalctl -u charm-gateway -n 20 --no-pager >&2 || true
	exit 1
fi

echo "== 语音链路自检"
curl -fsS --max-time 6 http://127.0.0.1:8790/health && echo || {
	echo "!! 网关 /health 不通" >&2
	exit 1
}
echo
echo "完成：语音识别 / 回答 / 朗读已可用。"
