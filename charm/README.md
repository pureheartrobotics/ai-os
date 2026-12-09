# Charm（工作名）

口袋个人 Agent 客户端 + 云端运行时。技术路线对齐 Meta Muse Charm：**设备只做入口，大脑在云端**；模型换成 **DeepSeek**。

与仓库里的 **AI OS 桌面按钮** 是两条产品线，互不共用硬件 BOM。

## 最小原型（本目录）

已实现：

| 能力 | 说明 |
| --- | --- |
| 每用户工作区 | 按 Cursor 登录身份隔离（`/v1/me/*`），数据存 Postgres（未配置时本地 PGlite） |
| DeepSeek 对话 | `deepseek-flash`；检索类问题才启用联网搜索 / 读链接 |
| 语音 | DeepSeek ASR 进、TTS 出；回答先显示再朗读 |
| 记忆 | 档案 / 长期记忆存库；写入前先压成一条事实并去重，每轮只注入稳定核心 + 当轮相关条目 |
| 连接器 | 笔记、提醒、**日历**（本地可写 + 只读 iCal 订阅）；敏感写操作走审批（Sentinel 简化版） |
| 设备 API | HTTP，供日后口袋硬件对接 |
| 手机 Web 壳 | `charm/app/public`：按住说话 / 打字 / 审批 |
| 小智语音网关 | `charm/voice-gateway`：小智设备直连，流式按句播放（独立部署，见其 README） |
| 防滥用 | 每用户每分钟轮次与写操作上限（存库，跨实例一致）、请求体积上限、调用超时 |

未做（有意留给下一阶段）：真实每用户云 VM、5G、指纹、真机 OLED 角色 UI、邮箱/日历真连接器。

## 怎么打开（手机 Grok Build）

不需要你自己开终端调试。在对话里确认 **Publish** 后，从聊天里的 **应用 pill** 打开 Charm 即可。

发布目录是 [`charm/app`](app/)（手机壳 + 同进程 API）。绑定密钥名：`DEEPSEEK_API_KEY`（在 Grok Build / Secrets 里填，不要贴到聊天）。

数据按 **Cursor 登录身份**隔离（`/v1/me/*`），并有对话/语音频率与体积上限。未绑 Key 时是**样例模式**；绑好 Key 并发布后走真实 DeepSeek。

## 开发者本机（可选）

```bash
# 推荐：与发布目录相同的本地预览
cd charm/app && npm start
# 打开 http://127.0.0.1:8787/
# 托管形态：public/ 静态页 + api/ 无服务器函数（见 vercel.json）

# 或：Python API + charm/web 静态页
cd charm/server && source .venv/bin/activate
pip install -r requirements.txt
export DEEPSEEK_API_KEY=sk-...
uvicorn charm_agent.main:app --reload --port 8787
```

## 日历

两种来源，写入方向刻意分开：

| 来源 | 读 | 写 |
| --- | --- | --- |
| **只读订阅**（Google / Outlook / Apple 的「私密地址」） | ✅ 缓存 10 分钟 | ❌ 永不回写 |
| **Charm 本地日程** | ✅ | ✅ 但要先确认 |

这样设计的原因：说错一句话最多多一条本地日程，绝不可能改动你真实的会议。

**接订阅**：网页「设置」里粘贴 `https://` 开头的 iCal 地址。地址只在服务端使用，
接口只回主机名，不回显完整 URL（它是 bearer 凭证）。

**服务端会拦截的目标**（`lib/calendar.mjs`）：非 https、带账号密码、非 443 端口，
以及 `localhost` / `127.0.0.0/8` / `10.x` / `192.168.x` / `172.16-31.x` / `169.254.x`（含云元数据）/
`.local` / `.internal` / IPv6 本地地址。重定向到这些地址同样拒绝。

**日程怎么写进去**：模型输出 `[[ACTION:calendar_add|标题|YYYY-MM-DD HH:MM|地点]]`，
进审批队列，确认后落库。时间只接受 `YYYY-MM-DD` 或 `YYYY-MM-DD HH:MM`；
「明天下午三点」这种含糊说法会被拒（`unparsed-time`）并让模型先问清楚——
**宁可多问一句，也不猜时间**。

重复日程（`RRULE` 的 DAILY / WEEKLY / MONTHLY，含 `BYDAY`、`COUNT`、`UNTIL`）会展开成
具体日期；不支持的规则退化成「只发生一次」，不会假装它每天都有。

**已知限制**

- 接口最多返回 14 天内的日程（`/v1/me/calendar?days=N`，N 上限 14），更远的日程不会展开。
- 地址校验是按主机名字符串做的，能挡住直连内网和重定向，但挡不住 DNS rebinding
  （域名先解析到公网、再改到内网）。真要防这一层，需要在出口做解析后 IP 校验。
- 订阅只在缓存过期（10 分钟）时抓取；抓取失败会继续用旧副本，`last_error` 里记原因。

## 邮箱（只读）

| 能力 | 状态 |
| --- | --- |
| 读发件人 / 主题 / 时间 / 未读数 | ✅ |
| 读正文、附件 | ❌ 根本不取 |
| 发信、回复、删除、标记已读 | ❌ 没有代码路径 |

**这不是“先不做”，是设计上做不到**：`charm/app/lib/mail.mjs` 里没有 SMTP、没有
`APPEND`/`STORE`/`EXPUNGE`，邮箱锁用 `readOnly: true` 打开。所以即使模型被误导，也不可能
发出信或改动你的邮箱。

**配置**（服务器环境变量，不经过网页、不入库）：

```bash
MAIL_IMAP_USER=you@gmail.com
MAIL_IMAP_PASSWORD=<应用专用密码>    # Gmail/QQ 都需要应用专用密码，不是登录密码
# MAIL_IMAP_HOST=...                # 非主流服务商时手动指定
```

已内置识别：Gmail、Outlook/Hotmail、QQ、163/126、iCloud、Yahoo。

**行为**

- 只有你问起邮件（含「邮件 / 收件箱 / 未读 / 有没有人给我发」等）时才会去连邮箱，
  其它问题不付这个网络代价
- 只取最近 20 封的信封，按 `Date` 排序，最多朗读 5 条
- 信封缓存在**内存**里 5 分钟，**不写数据库**——避免在你不知情的地方攒出一份可搜索的
  收件箱副本
- 失败只说类别（`auth-failed` / `timeout` / `tls-failed` / `fetch-failed`），
  不回显服务器原始错误，避免把账号名带出来

**已知限制**

- 只验证到「能连上 IMAP 并正确分类错误」这一步。**没有真实账号，所以成功登录、取信、
  排序的完整链路未在真邮箱上验证过**。
- 不支持 OAuth：Gmail 需要应用专用密码；只开 OAuth 的账号用不了。
- 只读 INBOX，不看其它文件夹。

## 到点主动提醒

提醒不再只是「记下来」，到点设备会自己开口。

**怎么算「到点」**：提醒的 `when` 由 `lib/when.mjs` 解析成绝对时间，支持两种写法：

| 写法 | 例子 |
| --- | --- |
| 明确日期 | `2026-12-10`、`2026-12-10 15:00`、ISO 时间戳 |
| 日常口语 | `明天下午三点`、`周五晚上`、`后天早上八点半`、`今晚八点`、`下周一十点`、`周三` |

解析不出来（`晚点`、`有空的时候`）就**只存不响**——宁可漏响，不在猜的时间吵你。
几条刻意的规则：

- 只说钟点不说哪天（`三点`）→ 拒绝，因为可能是今天也可能是明天
- `今天早上八点` 而现在已经晚上 → 拒绝，不补一个已经过去的时间
- `周三` 而今天正是周三、默认 9 点已过 → 顺延到下周，而不是立刻响
- `2026-13-01`、`2026-02-30` 这类不存在的日期 → 拒绝，不让它静默进位到别的日子

**怎么只响一次**：网关每 30 秒调一次内部接口领取到期提醒，领取是单条
`UPDATE ... RETURNING`，所以即使开了多个网关，同一个提醒也只会被一个进程拿走并播报。

**不会打断你**：以下情况这一轮直接跳过（下轮再试），不排队、不插话：

- 设备正在说话（`busy`）
- 用户正在说话（`listening`）
- 我们的回答还在播放（`pacer.isSpeaking()`）

**不会迟到的补播**：超过 6 小时的旧提醒不再补播，避免重启后一下子念一堆过期的。
10 分钟内的宽限期仍然会响（刚断线重连那种）。

**已经播过的不再喂给模型**：`listUpcomingReminders` 会排除 `notified_at` 非空的条目，
否则模型会在下一轮把刚播过的提醒又念一遍。

```bash
CHARM_REMINDER_POLL_MS=30000   # 设为 0 关闭主动提醒
```

## 文档

- [产品简报](docs/product-brief.md)
- [架构](docs/architecture.md)
- [与 Muse Charm 的能力对照](docs/vs-muse-charm.md)
- [硬件规格（对齐 Charm，独立于桌面按钮）](docs/hardware.md)

## 环境变量

| 变量 | 必需 | 说明 |
| --- | --- | --- |
| `DEEPSEEK_API_KEY` | 是 | DeepSeek Open Platform Key |
| `CHARM_INTERNAL_TOKEN` | 语音网关必需 | 网关调用内部接口的口令，≥16 位；不设则内部接口一律 503 |
| `CHARM_DATA_DIR` | 否 | 默认 `charm/data` |
| `CHARM_MODEL` | 否 | 默认 `deepseek-flash` |
| `CHARM_VOICE_ID` | 否 | TTS 音色，默认 `stella` |
| `CHARM_TZ_OFFSET_MINUTES` | 否 | 日历按哪个时区算「今天」，默认 480（UTC+8） |
| `MAIL_IMAP_USER` | 否 | 邮箱地址；设置后才启用只读邮箱 |
| `MAIL_IMAP_PASSWORD` | 否 | 应用专用密码（不是登录密码） |
| `MAIL_IMAP_HOST` | 否 | 非主流服务商时手动指定 IMAP 主机 |
| `CHARM_PGLITE_DIR` | 否 | 本地数据库目录；测试用它隔离，避免动开发数据 |
