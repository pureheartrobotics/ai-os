# Charm 自托管部署（阶段 B）

把 `charm/app` 作为长驻 Node 服务跑，配本机 Postgres 与 Caddy，语音网关只在内网监听。
这台机器替掉了无服务器形态的三个限制：没有 60 秒上限、有常驻调度器、进程可复用连接。

```text
                   ┌──────────────── 一台 2 vCPU / 4 GB ────────────────┐
设备 / 网页 ──HTTPS─> Caddy :443 ──> charm-server :8787                    │
                              └───> /xiaozhi/v1/ (WS) ──> voice-gateway :8790
charm-server ── setInterval 30s ──> 写 charm_reminder_outbox ──┐          │
voice-gateway ── 每 30s 领取 ─────────────────────────────────>┘          │
                    └── charm-server ⇄ Postgres (本机, 每日 pg_dump) ─────┘
```

只有 Caddy 暴露到公网；`charm-server` 与 `voice-gateway` 都只监听 `127.0.0.1`。

## 0. 阿里云上要先处理的四件事

如果你的机器是阿里云 ECS（2 核 4 GiB 足够跑这一整套），这几条会直接卡住你：

| 事项 | 说明 |
| --- | --- |
| **安全组** | 控制台默认只开 22。必须在安全组入方向放行 **80** 与 **443**。Caddy 申请证书要 80，对外服务要 443。**不要**放行 8787 / 8790——那两个只监听 `127.0.0.1`，放行了也没用，只会让扫描器注意到你。 |
| **域名备案** | 中国大陆地域的 ECS，**80/443 绑域名需要 ICP 备案**。没备案的域名解析过去会被拦截。两种绕法：用香港/新加坡地域（不需要备案），或先只用 IP + 自签证书在内网验证（设备用 `wss://` 时会报证书错误）。 |
| **软件源** | Ubuntu 镜像默认的源在国内偏慢，`apt install postgresql caddy` 可能等很久。可以换成阿里云内网源（`mirrors.cloud.aliyuncs.com`）。 |
| **时区** | 镜像默认 UTC。`timedatectl set-timezone Asia/Shanghai`，否则看 journald 的时间戳要心算 8 小时。 |

`CHARM_TZ_OFFSET_MINUTES=480` 控制的是**提醒的「今天」**，和系统时区无关，两个都设一下最省心。

## 1. 一次性准备

```bash
sudo apt update
sudo apt install -y nodejs postgresql caddy
sudo -u postgres createuser charm --pwprompt
sudo -u postgres createdb charm -O charm
```

Node 需要 **≥ 20**。`apt` 里的版本可能偏旧，先确认：

```bash
node -v    # 低于 v20 就装 NodeSource 的源
```

把仓库放到 `/opt/charm`，装依赖：

```bash
cd /opt/charm/charm/app && npm ci --omit=dev
cd /opt/charm/charm/voice-gateway && npm ci --omit=dev
```

## 2. 密钥

只放在 `/etc/charm/charm.env`，权限 `600`、属主 `charm`：

```bash
sudo install -d -o charm -g charm -m 755 /etc/charm
sudo install -o charm -g charm -m 600 /dev/null /etc/charm/charm.env
sudo -u charm tee /etc/charm/charm.env >/dev/null <<'EOF'
DATABASE_URL=postgresql://charm:<密码>@127.0.0.1:5432/charm
DEEPSEEK_API_KEY=<你的 Key>
CHARM_INTERNAL_TOKEN=<至少 16 位随机串，网关与网页共用>
CHARM_OWNER_TOKEN=<至少 24 位随机串>
CHARM_TZ_OFFSET_MINUTES=480
EOF
```

生成两个随机串：

```bash
head -c 32 /dev/urandom | base64 | tr -d '/+='
```

### 为什么需要 `CHARM_OWNER_TOKEN`

自建机器上**没有 Cursor 登录**。而配对设备的接口只允许「本人」调用——没有本人，就签不出第一个配对码，
设备永远配不上，网页也打不开。这是死循环。

所有者令牌就是这个安装的「本人」：装的时候生成一次，填进环境变量，之后网页和终端都用它。

```bash
# 网页：设置 › 所有者令牌，粘贴一次，存在浏览器 localStorage
# 终端：每次请求带 Authorization
curl -H "Authorization: Bearer $CHARM_OWNER_TOKEN" http://127.0.0.1:8787/v1/me
```

几条约束：

- **它就是这个人**。谁拿到它谁就是所有者，所以只放环境变量，不要贴群、不要放截图、不要进 URL。
- 少于 24 位会被当成未配置（而不是被接受）。
- 换令牌等于换工作区——旧数据还在，新令牌看到的是干净的。所以**别随便轮换**，除非怀疑泄露。
- 托管环境不需要它：那边有 Cursor 登录。

**不要**把 `CHARM_DEVICE_TOKEN` 设成生产值：设备走配对令牌。那个变量只留给台面调试。

## 3. 起服务

```bash
sudo cp deploy/charm-server.service deploy/charm-gateway.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now charm-server charm-gateway
curl -s localhost:8787/health
```

两个单元都已按「只读根 + 私有 tmp + 最小权限」写好，见同目录的两个 `.service` 文件。
提交前用 `systemd-analyze verify` 校验过——它抓到过一个真 bug：`StartLimitIntervalSec`
必须放在 `[Unit]`，放 `[Service]` 会被静默忽略，那套重启退避就完全不生效。

改完单元后自己再跑一遍：

```bash
systemd-analyze verify deploy/charm-server.service deploy/charm-gateway.service
```

## 4. TLS 与反向代理

```bash
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile   # 先把域名改成你的
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

Caddy 负责证书与 HTTP→HTTPS 跳转。WebSocket 的 `/xiaozhi/v1/` 由 Caddy 透传到网关，
所以设备只需要知道 `wss://<域名>/xiaozhi/v1/`，不必单独开端口。

## 5. 备份

```bash
sudo cp deploy/charm-backup.sh /usr/local/bin/charm-backup
sudo chmod +x /usr/local/bin/charm-backup
sudo -u charm /usr/local/bin/charm-backup /var/backups/charm
```

建议加进 `charm` 用户自己的 crontab（每日 03:20，保留 14 天）：

```bash
sudo crontab -u charm -e
```

```cron
# 五段式：这是用户 crontab，不能再写用户名。抄成六段（/etc/cron.d 格式）会让
# cron 把 `charm` 当成命令去执行，任务静默失败。
# 日志放在备份目录里：charm 用户不能写 /var/log，重定向失败会让整条 cron 静默不执行。
20 3 * * * /usr/local/bin/charm-backup /var/backups/charm >> /var/backups/charm/backup.log 2>&1
```

**备份没验证过等于没有备份**。脚本本身有一组测试（用桩程序，不需要真 Postgres）：

```bash
charm/deploy/test-backup.sh
```

它验证三件容易写错的事：校验失败的 dump **不会**被改成正式文件名、失败时不留下临时文件、
旧文件按天数清理。之后每月挑一份 dump 恢复到临时库再验一次真实链路：

```bash
# 注意：dump 是 600、属主 charm，postgres 用户读不到。直接 pg_restore 会报
# "Permission denied"——那条错误看起来像备份坏了，实际只是权限。先复制一份可读的。
LATEST=$(sudo ls -t /var/backups/charm/*.dump | head -1)
sudo cp "$LATEST" /tmp/restore_probe.dump && sudo chmod 644 /tmp/restore_probe.dump

sudo -u postgres createdb charm_restore_check
sudo -u postgres pg_restore -d charm_restore_check /tmp/restore_probe.dump
sudo -u postgres psql -d charm_restore_check -c 'select count(*) from charm_profile'
sudo -u postgres dropdb charm_restore_check
sudo rm -f /tmp/restore_probe.dump
```

这条演练我实际跑过一次（2026-12-11）：恢复出 2 profiles / 12 messages / 3 reminders，
与线上一致。**没有演练过的备份不算备份。**

## 6. 守护检查（watchdog）

服务自己出问题时，必须有人被告知，而不是等你发现用不了。`watchdog.mjs` 由 cron 每 5 分钟
跑一次，检查四项：

| 检查 | 判定 |
| --- | --- |
| `charm-server` | `/health` 返回 200，且 `ok !== false` **且调度器在推进** |
| `voice-gateway` | `/health` 返回 200 且 `ok !== false`（127.0.0.1:8790） |
| 磁盘 | 根分区剩余 ≥ 20%（`CHARM_MIN_FREE_DISK_PCT`） |
| 备份 | 最新 dump 不超过 48 小时（`CHARM_MAX_BACKUP_AGE_H`） |

第一条比「端口开着」严格，因为提醒是这台机器存在的主要理由。一个卡住的调度器
（await 永不返回、连接池耗尽）照样能让 `/health` 回 200，而提醒已经停了——用户那边
只是「今天没叫我」，听起来像运气，不像故障。

服务端为此维护一个心跳：每次 tick **完成后**才记录时间。超过三个扫描间隔没有完成的
tick，`/health` 就返回 `ok:false`，并在 `scheduler` 字段里说明停了多久。刻意关掉调度
（`CHARM_SCHEDULER=0`）不算故障，会报成 `enabled:false`。

**只在状态变化时发信**，持续故障每 6 小时重提一次，故障项集合变化时也立即重发——
否则「网关坏了」的告警会把随后「磁盘写满」的那封吃掉。发信复用已有 SMTP 凭据。

```bash
sudo install -m 755 deploy/watchdog.mjs /usr/local/bin/charm-watchdog.mjs

# 扩展名不能省：Node 靠 .mjs 才按 ES 模块解析，去掉就变 CommonJS 直接报错，
# 而 cron 的输出只进日志，没人会看到。
#
# 解释器写绝对路径，不要用 `command -v node`：cron 不继承登录 shell 的 PATH，
# 而官方 tar 包装在 /usr/local/bin（不在 sudo 的 secure_path 里）。取值取错，
# 条目会变成没有解释器的空行——任务永远不跑，也永远不会有人知道。
NODE_BIN="$(command -v node)"
sudo crontab -u charm -l | grep -q charm-watchdog || \
  ( sudo crontab -u charm -l; \
    echo "*/5 * * * * $NODE_BIN /usr/local/bin/charm-watchdog.mjs >> /var/backups/charm/watchdog.log 2>&1" \
  ) | sudo crontab -u charm -

# 先试跑：0 = 一切正常，1 = 发现了故障并已告警（也是正常工作），2 = 脚本自身出错
sudo -u charm "$NODE_BIN" /usr/local/bin/charm-watchdog.mjs; echo "退出码 $?"
```

`bootstrap.sh` 会自动完成上面这些，并且当场试跑一次——写了 cron 行不等于它跑得起来。

不真发信、只看会发什么内容：

```bash
sudo -u charm CHARM_WATCHDOG_DRY_RUN=1 "$NODE_BIN" /usr/local/bin/charm-watchdog.mjs
```

它自己读 `/etc/charm/charm.env`——cron 不继承登录 shell，拿不到 SMTP 凭据和所有者令牌时
`sendMail` 会以 `send-disabled` 静默返回，检查逻辑再对也一封发不出去。

测试用桩，不需要真服务：

```bash
node charm/deploy/test-watchdog.mjs
```

### 6.1 看守看守者

watchdog 靠 cron 启动，它最大的弱点就是它自己：cron 停了、条目被改坏、脚本崩了，
它就不再检查任何东西，而那段时间里一切看起来都正常。**一个从不运行的守护检查比没有
更糟**，因为它让人以为有人在看。

所以两边互相看着：

| 方向 | 谁看谁 | 怎么知道 |
| --- | --- | --- |
| 正常 | watchdog 读服务 `/health` | 发现问题发信 |
| 反向 | 服务读 watchdog 的状态文件 | 太久没跑就自己发信 |

watchdog 每轮（无论健康与否）把 `lastRunAt` 写进 `/var/backups/charm/watchdog.json`，
`charm-server` 每个调度 tick 读一次，超过 20 分钟没动就发信「Charm 自检已停止」，
并在恢复后发「Charm 自检恢复运行」。持续停摆每 6 小时重提一次。

不会互等死锁：watchdog 读的是 HTTP 接口，服务读的是一个 JSON 文件。

判定上的几个刻意选择：

- **状态文件不存在 = 健康**。托管形态没有 watchdog，报成故障等于每次部署都不停发信。
- **文件内容坏了 = 健康**。可能只是写到一半；误报会训练人忽略告警。
- **不并进 `/health` 的 `ok`**。watchdog 恢复后第一次探测会发现自己文件过期，
  算进 `ok` 就会把一份关于自己的诊断记成「charm-server 异常」。字段照常输出，供人看。

手动模拟一次：

```bash
# 把运行时间调旧，等一个 tick
sudo python3 -c "
import json; p='/var/backups/charm/watchdog.json'
d=json.load(open(p)); d['lastRunAt']=0; json.dump(d,open(p,'w'))"
sleep 35
sudo journalctl -u charm-server -n 20 | grep self-watch   # → self-watch: stale
```

## 7. 早晨播报

不用等用户开口，每天早上把今天的安排说一遍。这是「助理」和「问答框」的分界线。

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `CHARM_BRIEFING_TIME` | `07:30` | 用户本地时区的播报时间（受 `CHARM_TZ_OFFSET_MINUTES` 影响） |
| `CHARM_BRIEFING` | 开 | 设 `0` 关闭 |
| `CHARM_BRIEFING_EMAIL` | 开 | 设 `0` 只写发件箱，不寄邮件 |
| `CHARM_BRIEFING_WEEKENDS` | 关 | 默认周末不播报；设 `1` 则周末照常 |
| `CHARM_BRIEFING_ONLY_WITH_EVENTS` | 开 | 默认只在当天有日程或提醒时播报；设 `0` 则空日子也说 |

内容来自已有数据，全部是确定性的：

- 今天的日程（定时在前，全天单独说）
- 今天还没到点的提醒
- 未读邮件数量

**刻意不调用模型。** 播报的可靠性比措辞重要：一次超时或额度用尽就等于今天没播报，
而用户看到的只是「今天它没说话」。模板由确定性数据拼出来，不花钱、不失败、没有延迟。

**措辞按日期变化，但不用随机数。** 每天固定几句说法（「今天有3个安排」/「今天安排了
3件事」/「今天要处理3件事」……），用日期做种子挑一句。这样每天读起来不完全是同一个
句式，但同一天永远得到同一句——补发窗口里可能重试（一次 SMTP 抖动就会重来一轮），
随机数会让同一天说两遍不一样的话，也没法写测试。多样化只改说法，不改事实：几个安排、
哪几条提醒、多少未读，每天一致。

**两条通道，缺一不可。** 发件箱是拉取式的——早上七点半没人开着网页，那条播报就会在
四小时后无声过期。所以同时寄一封邮件：邮件是唯一能送到不在线的人手上的通道。邮件发
不出去不算失败，发件箱里那条还在。

邮件**按收件地址去重**，不按 workspace。真机上第一次播报寄了两封到同一个邮箱——库里
有两个 workspace（一个是早期测试留下的），而邮件发给的是配置里那个地址。收件人是人，
不是 workspace，同一个人不该收到两遍「早上好」。

未读数超过 50 就不念了。「邮箱有 2024 封未读」是多年积压，不是今天的信号；每天念同
一个大数字只会让整条播报被忽略。

三个设计约束：

1. **一人一天一条。** 由 `charm_briefings` 表的主键 `(user_key, day)` 保证。调度器每
   30 秒问一次，靠的是那个原子插入，而不是「先查后插」——后者在重复调用下会发两条。
2. **迟到会补，但不会补到下午。** 07:30 服务器可能在重启，所以之后四小时内仍会补发；
   超过就放弃今天。十二点说「早上好，今天有两个安排」很奇怪。
3. **没有安排的日子不播报。** 早上把人叫起来说「今天没有日程安排」，是这条链路最没
   价值的一种输出。判据是「当天有日程或提醒」——未读邮件不算，它没有时间点，单独一封
   「你有 3 封未读」撑不起一条早安。

   代价要说清楚：名额在判断之前就占掉了，所以如果日历订阅九点才同步出今天的会议，
   今天不会补播。这是刻意的取舍——那条会议自己的提醒仍会按时响，而中午突然收到一封
   「早上好，今天三点有会」更奇怪。

4. **周末不播报。** 周末早上多数人不想起床就被念一遍日程。这是开关不是硬编码，因为
   「周末」对有些人反而更忙——`CHARM_BRIEFING_WEEKENDS=1` 可以打开。

星期几**按用户时区算**，不按 UTC。北京周一 07:00 在 UTC 里还是周日 23:00，按 UTC 判断
会把周一早上当成周末而静默——这类错误只在特定时段出现，很难被注意到。

播报和提醒共用 `charm_reminder_outbox`，用 `kind` 区分：提醒会念成「提醒你：…」，
播报原样念出来。播报在发件箱里留 4 小时（提醒只有 30 分钟）——人可能九点才打开网页。

验证播报确实会到（把时间设成刚刚过去）：

```bash
CHARM_BRIEFING_TIME=$(TZ=Asia/Shanghai date -d '-10 min' +%H:%M) \
  PORT=18990 CHARM_PGLITE_DIR=/tmp/briefing-probe node server.mjs
# 日志里应出现：briefing queued for owner_...

curl -s -H "Authorization: Bearer $CHARM_OWNER_TOKEN" \
  http://127.0.0.1:18990/v1/me/reminders/announcements | jq '.announcements[0]'
# → { "kind": "briefing", "text": "早上好。今天有1个安排：…" }
```

## 8. 观测

服务每 `CHARM_METRICS_INTERVAL_MS`（默认 60 秒）往 journald 打一行 JSON，也能按需拉取。

```bash
# 最近几行指标
journalctl -u charm-server --since '-10 min' | grep 'metrics {' | tail -5

# 随时拉一份快照（要内部口令，不是公开端点）
curl -s -H "x-charm-internal: $CHARM_INTERNAL_TOKEN" \
  'http://127.0.0.1:8787/api/internal/voice?action=metrics' | jq .
```

字段与用法：

| 字段 | 看什么 |
| --- | --- |
| `turns.{ok,error,timeout,quota}` | `timeout` 涨说明模型慢；`quota` 涨说明撞到每分钟/每日上限 |
| `turn_duration` | 分桶计数。`>30000ms` 出现就说明有回合超过了 30 秒 |
| `model_calls.{chat,asr,tts}` | **这是花钱的地方**。`error` 涨而 `ok` 不动 = 上游在挂 |
| `reminders_queued` | 应约等于「到期提醒数」。长期为 0 而用户说没收到提醒 = 调度器没在跑 |
| `device_auth.rejected` | 持续增长 = 有设备在拿错令牌重试，或有人在猜 |

几条刻意的限制：

- **只有聚合数字，没有用户标识、没有原文。** 计数里不含 user key、设备 id、提醒文本——
  一行日志要能直接贴给别人看而不泄露任何人的内容。
- **进程内计数，重启归零。** 每行带 `since`，所以「重启后」和「一直没涨」不会混淆。
- **不做时间序列。** 要历史就靠 journald 自己保留，别在这台机器上装 Prometheus。

`CHARM_METRICS_INTERVAL_MS=0` 可关掉周期日志；内部端点仍然可用。

## 9. 常驻服务多了什么

| 能力 | 无服务器 | 本部署 |
| --- | --- | --- |
| 单次调用上限 | 60 秒 | 无（仍受各模型调用自己的超时约束） |
| 提醒 | 设备在线才响 | 调度器每 30s 扫描，写进发件箱；网页与网关各自领取 |
| 早晨播报 | 做不到（没有常驻进程） | 每天定点由调度器排一条，一人一天一条 |
| 超时重试 | 超时后不再盲目重试（会顶到 60s） | 同一策略，但现在可以把 `CHARM_CHAT_TIMEOUT_MS` 放宽 |
| 连接 | 每次新进程 | 复用 Postgres 连接池 |

调度器与网关**都**能领取提醒，且都是 compare-and-swap，所以同时运行不会重复播报——
测试 `charm/app/test/reminder-outbox.test.mjs` 专门覆盖了这个竞争。

## 10. 与托管形态并存

`charm/app/api/**` 原样保留了无服务器入口。两套可以同时跑（各自连自己的库，或共用同一个
Postgres 但只让其中一套跑调度器：另一套设 `CHARM_SCHEDULER=0`）。

不要两套都连同一个库又都开调度器又都开网关——虽然领取是原子的不会重复播报，但会在审计里
留下两倍的扫描痕迹，排查时容易误判。

## 11. 回滚

服务挂了就把 Caddy 指回托管域名，或直接 `systemctl stop charm-server`。
数据在 Postgres 里，与托管形态的 `DATABASE_URL` 是同一套 schema，可以互导。
