#!/usr/bin/env bash
# 修复公钥登录：把部署公钥装到 root 与当前用户，并修正 sshd 的常见拦截。
#
# 用法：sudo bash fix-ssh-access.sh
#
# 公钥从同目录的 charm_deploy.pub 读，不手打——手动转录过一次，一个字符
# 之差就变成了畸形的 base64，sshd 会静默跳过那一行，表现为「加了还是连不上」。
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PUB_FILE="$HERE/charm_deploy.pub"
SSHD_CONF=/etc/ssh/sshd_config

if [[ "$(id -u)" -ne 0 ]]; then
	echo "需要 root：sudo bash $0" >&2
	exit 1
fi

if [[ ! -r "$PUB_FILE" ]]; then
	echo "找不到公钥文件：$PUB_FILE" >&2
	exit 1
fi
PUB="$(tr -d '\r' <"$PUB_FILE" | head -1 | sed -e 's/[[:space:]]*$//')"

# Validate before touching anything: a malformed line in authorized_keys is
# skipped silently by sshd, which is the worst possible failure mode here.
if ! printf '%s\n' "$PUB" | ssh-keygen -lf /dev/stdin >/dev/null 2>&1; then
	# Some ssh-keygen versions refuse /dev/stdin; fall back to a temp file.
	tmpk="$(mktemp)"
	printf '%s\n' "$PUB" >"$tmpk"
	if ! ssh-keygen -lf "$tmpk" >/dev/null 2>&1; then
		echo "公钥文件内容不是合法公钥，停止：$PUB_FILE" >&2
		cat "$PUB_FILE" >&2
		rm -f "$tmpk"
		exit 1
	fi
	FP_LINE="$(ssh-keygen -lf "$tmpk" 2>/dev/null)"
	rm -f "$tmpk"
else
	FP_LINE="$(printf '%s\n' "$PUB" | ssh-keygen -lf /dev/stdin 2>/dev/null)"
fi
echo "公钥校验通过: ${FP_LINE:-（无法显示指纹）}"
KEYBODY="$(printf '%s' "$PUB" | awk '{print $2}')"

	echo "== 安装公钥"
for d in /root "${HOME:-/root}"; do
	[[ -d "$d" ]] || continue
	mkdir -p "$d/.ssh"
	chmod 700 "$d/.ssh"
	touch "$d/.ssh/authorized_keys"

	# Rebuild the file from its other lines plus our key exactly once. Editing in
	# place would let a duplicated line survive, and a repeated key line makes
	# sshd give up under StrictModes.
	tmp="$(mktemp)"
	awk -v fp="$KEYBODY" 'index($0, fp) == 0' "$d/.ssh/authorized_keys" >"$tmp"
	printf '%s\n' "$PUB" >>"$tmp"
	mv "$tmp" "$d/.ssh/authorized_keys"

	chmod 600 "$d/.ssh/authorized_keys"
	owner="$(stat -c %U "$d" 2>/dev/null || echo root)"
	group="$(stat -c %G "$d" 2>/dev/null || echo root)"
	chown "$owner:$group" "$d/.ssh" "$d/.ssh/authorized_keys" 2>/dev/null || true
	command -v restorecon >/dev/null 2>&1 && restorecon -R "$d/.ssh" 2>/dev/null || true
	echo "  $d/.ssh/authorized_keys 就绪（属主 $owner，公钥 1 份）"
done

echo "== 检查 sshd 是否拒绝 root 公钥登录"
if [[ -f "$SSHD_CONF" ]]; then
	cur="$(grep -Ei '^[[:space:]]*PermitRootLogin' "$SSHD_CONF" | tail -1 | awk '{print $2}')"
	echo "  当前 PermitRootLogin=${cur:-未设置}"
	if [[ "${cur:-yes}" == "no" ]]; then
		# prohibit-password = 允许公钥、禁止密码。这正是我们要的。
		cp "$SSHD_CONF" "$SSHD_CONF.bak.$(date +%s)"
		sed -i -E 's/^[[:space:]]*PermitRootLogin[[:space:]]+no/PermitRootLogin prohibit-password/I' "$SSHD_CONF"
		echo "  已改为 prohibit-password（允许密钥，仍禁密码）"
	fi
	if ! grep -qEi '^[[:space:]]*PermitRootLogin' "$SSHD_CONF"; then
		echo "PermitRootLogin prohibit-password" >>"$SSHD_CONF"
		echo "  已追加 PermitRootLogin prohibit-password"
	fi
fi

echo "== 校验配置并热加载"
if sshd -t 2>/dev/null; then
	systemctl reload sshd 2>/dev/null || systemctl reload ssh 2>/dev/null || true
	echo "  sshd 配置有效，已 reload"
else
	echo "  sshd -t 失败，未 reload（你当前会话不受影响）" >&2
	sshd -t 2>&1 | head -5 >&2
fi

echo
echo "== 诊断"
echo "LOGIN_USER=$(whoami 2>/dev/null)"
echo "HOME=${HOME:-?}"
sshd -T 2>/dev/null | grep -Ei '^(authorizedkeysfile|permitrootlogin|pubkeyauthentication|strictmodes|passwordauthentication)' || echo "  (读不到 sshd -T)"
echo "SELinux: $(getenforce 2>/dev/null || echo 未知)"
ls -l /root/.ssh/authorized_keys "${HOME:-/root}/.ssh/authorized_keys" 2>/dev/null

# Verify what actually landed on disk, not what we intended to write. One
# unrelated or malformed line in the file makes `ssh-keygen -lf` refuse the whole
# file, so each candidate key is checked on its own via a temp file (`-lf -` is
# not supported by every ssh-keygen build).
for f in /root/.ssh/authorized_keys "${HOME:-/root}/.ssh/authorized_keys"; do
	[[ -r "$f" ]] || continue
	line="$(awk -v fp="$KEYBODY" 'index($0, fp) { print; exit }' "$f")"
	if [[ -z "$line" ]]; then
		echo "  $f: 未找到部署公钥"
		continue
	fi
	tk="$(mktemp)"
	printf '%s\n' "$line" >"$tk"
	echo "  $f: $(ssh-keygen -lf "$tk" 2>&1 | head -1)"
	rm -f "$tk"
done
echo "期望指纹: ${FP_LINE:-见上方“公钥校验通过”一行}"
echo
echo "================ 完成 ================"
