# Charm · 服务器部署（对标 Muse 的三层结构）

更新：2026-12-10。Muse 一侧依据 Meta 官方博客、官方帮助中心与公开拆解报道，**不是实测**；
我们一侧全部是本仓库代码。

## 1. 先把两边的形状摆清楚

Muse 不是「一个后端」，是三层：

| 层 | Muse 的做法（公开资料） | 我们现在的做法 |
| --- | --- | --- |
| 客户端 | 口袋机（Snapdragon Wear Elite、2" OLED、指纹键、3 麦、前 5MP / 后 9MP、5G+Wi‑Fi+BT、4GB/64GB、IP54、约 24h）；iOS/Android/Web 连**同一台用户 VM** | 手机网页（PWA 式）；小智协议网关接 ESP32 类设备 |
| 控制面（每用户） | 每用户一台云 VM，`systemd-nspawn` 运行单元（root 映射到非特权 UID）；`hatch-safety` 分类器、`privsep` 连接器、`hatch-authd` 凭据代持、`Sentinel` 授权与出网判定各自是独立 systemd 单元；单元之间用 Unix socket + `SO_PEERCRED` | 单个无服务器函数 + 一个共享 Postgres；没有 VM、没有独立进程 |
| 执行面 | Postgres 独立于运行单元；推理与遥测走受限代理路径；eBPF 做污点出网 | `lib/egress.mjs`（按用途限定主机与凭据）+ `lib/taint.mjs`（读过第三方内容就收回自动联网）+ `lib/grants.mjs` 审批 |

**结论一句话**：Muse 的隔离靠**进程与内核**，我们的隔离靠**代码规则**。代码规则能挡住同一类
攻击（见 README「沙箱」一节），但挡不住「函数代码本身被换掉」。这是选型差异，不是疏忽——
代价换来了现在几乎零运维。

## 2. 现在跑在哪（事实）

| 项 | 现状 | 出处 |
| --- | --- | --- |
| 网页 + API | 同一个无服务器项目，`public/` 静态页 + `api/**` 函数，`maxDuration: 60` | `charm/app/vercel.json` |
| 数据库 | 平台注入 `DATABASE_URL` 的 Postgres；未配置时退回本地 PGlite | `charm/app/lib/db.mjs` |
| 身份 | Cursor 登录 JWT → `workspaceKey()` | `charm/app/lib/auth.mjs` |
| 语音长连接 | 无服务器接不了 WS，所以网关单独部署（容器） | `charm/voice-gateway/` |
| 定时任务 | **没有调度器**：到期提醒由网关每 30s 拉一次 | `CHARM_REMINDER_POLL_MS` |
| 限流 | 每用户每 60s 20 轮对话 / 40 次写入（存库，跨实例一致） | `lib/agent.mjs` |

三处结构性缺口，都是「无服务器」直接带来的：

1. **没有后台进程**。网关一停，提醒就不响；换台设备也要自己再拉一遍。
2. **单次调用 60 秒封顶**。语音回合是 ASR → 模型 → TTS 串行，长回答会顶到上限。
3. ~~**身份绑死在 Cursor**。硬件上没有浏览器登录态。~~ 已解决：设备配对（见下）。

### 身份问题已经解决了

原来网关靠 `CHARM_DEVICE_TOKEN` + `CHARM_USER_KEY_<device-id>` 环境变量确定设备归属，
等于「谁拿到那把共享令牌就能冒充任何映射的用户」，吊销只能改环境变量重启。

现在每个设备有自己的令牌：网页出 8 位一次性配对码 → 设备换令牌 → 令牌带 `Bearer` 调
`/v1/me/*`。库里只存令牌哈希，可单台撤销且立即生效，设备令牌不能增删其它设备。

细节见 `charm/README.md` 的「设备配对」一节。

## 3. 目标拓扑（分三阶段，每阶段可独立收工）

### 阶段 A · 留在托管上把该补的补上（已完成）

- [x] 按日上限：`takeTurn` / `takeWrite` 除 60s 窗口外增加按日配额（默认 400/400，
      按 `CHARM_TZ_OFFSET_MINUTES` 跨天重置），设置页显示今日已用
- [x] 去掉对外部字体的请求：`index.html` 已无 `fonts.googleapis.com` 引用，改用系统字体栈
- [x] 日历订阅保存：`PUT /v1/me/calendar/feed` 只存不抓，抓取交给下一次读取；
      并加 `FEED_MIN_FETCH_GAP_MS`（60s）下限，`force` 也不能绕
- [ ] 提醒仍单点依赖网关轮询——这一条留给阶段 B 的长驻调度器

验收：安全审查三条清零；`charm/app` 241 项测试通过、`charm/voice-gateway` 63 项通过。

### 阶段 B · 一台小机器装下控制面（推荐先做这个）

把 `charm/app` 以**长驻 Node 服务**部署（`local-preview.mjs` 的路由已经证明同一套 handler
可以直接跑在 `http.createServer` 上），配一个 Postgres 和一个反向代理：

```text
             ┌──────────────────── 一台 2 vCPU / 4 GB VM ────────────────────┐
设备 / 网页 ──HTTPS──> Caddy (TLS, 限流) ──> charm-server (Node, 复用 api/**)
                                     └────> Postgres (本机, 每日 pg_dump 到对象存储)
小智设备 ────WSS──────> voice-gateway (容器, 已有 Dockerfile/compose)
                                     └──── HTTP(X-Charm-Internal) ──> charm-server
                                     └──── 每 30s 领取到期提醒 ─────> charm-server
```

具体清单：

| 事项 | 做法 | 为什么值得 |
| --- | --- | --- |
| 长驻服务 | 新增 `charm/app/server.mjs`（生产版 `local-preview`：真实鉴权、访问日志、优雅退出） | 摆脱 60s 上限，ASR/TTS 串行不再怕 |
| 调度器 | 服务内起一个 `setInterval` 提醒领取器，网关保留「设备在线时优先本地播报」 | 提醒不再依赖网关存活 |
| 数据库 | 本机 Postgres 16，`DATABASE_URL` 指向它；每日 `pg_dump` | 数据自己拿着，可迁移 |
| TLS | Caddy 自动证书；`voice-gateway` 只监听内网，不直接暴露 8790 | 现在 compose 把网关绑 0.0.0.0 |
| 密钥 | `.env` 600 权限 + systemd `LoadCredential=`；`DEEPSEEK_API_KEY` 只有出口模块能取 | 与现有 `lib/egress.mjs` 设计一致 |
| 观测 | `/health` 已有；补一条「今日轮次/写入/DeepSeek 失败数」的计数日志，按天轮转 | 现在是盲飞 |
| 备份 | Postgres 每日 dump + 每周恢复演练脚本 | 无服务器托管时这些平台代劳，自建就得自己担 |

估算（未询价，仅供选型）：2 vCPU / 4 GB / 40 GB 的云主机约 ¥70–150/月，对象存储备份几元/月。
对比 Muse 那种「每用户一台 VM」，我们这一步是**所有用户共用一台**，隔离仍是逻辑隔离。

验收：拔掉网关，提醒照样到点生成、设备重连后补播；一次长回答（>60s）能完整走完。

### 阶段 C · 才谈「每用户隔离」

到这一步才值得抄 Muse 的执行面：每用户一个容器（不是 VM，先把成本压住），容器里只放
workspace 与工具；连接器凭据与出网判定留在宿主机的独立进程里，用 Unix socket + peer 校验通信。
触发条件很明确：**开始接第二个真实用户、或开始跑模型生成的代码**。在此之前做，收益全是负的。

## 4. 认证（已完成）

原来 `/v1/me/*` 只认 Cursor JWT，而口袋设备没有浏览器；网关靠 `CHARM_DEVICE_TOKEN` +
`CHARM_USER_KEY_<device-id>` 环境变量把设备映射到用户键，等于「谁拿到那把共享令牌谁就能冒充任何人」。

现在跑的是这一套：

1. 网页「设置 › 配对新设备」生成 **8 位配对码**（10 分钟有效、只显示一次）
2. 设备把配对码提交到 `POST /v1/pair`，换回自己的**设备令牌**（库里只存 SHA-256）
3. 设备带 `Authorization: Bearer <设备令牌>` 调 `/v1/me/*`，服务端据此取工作区
4. 「设置」页列出已配对设备，可逐台撤销，撤销立即生效

还有一条刻意保留：**设备令牌不能增删设备**。一台设备丢了，不至于让拿到它的人把整个账号都控制住。

硬件和网页因此是同一个账号下的两个入口，和 Muse「多入口连同一台用户 VM」对齐。

## 5. 与 Muse 的差距，按重要度排

| 差距 | 影响 | 我们的补救 |
| --- | --- | --- |
| 没有独立授权进程（Sentinel） | 函数代码被换掉即失守 | 阶段 B 起把 `grants`/`egress` 判定挪到独立小进程，先做「同一台机器、不同进程」 |
| 没有每用户隔离 | 多用户时数据靠 SQL 条件，不靠边界 | 阶段 C；在此之前明确「单用户/家庭内使用」的产品定位 |
| 没有注入分类器 | 只有确定性消毒 | 可在模型调用前加一次 `hatch-safety` 式的分类调用（成本换安全） |
| 没有 5G / 摄像头 | 场景少一半（出门、看图） | 首版 Wi‑Fi only；摄像头看 M2 评估，硬件侧见 `hardware.md` |
| 模型能力 | 单轮对话 + 按需联网，长任务弱 | 与部署无关，属模型选型问题 |

## 6. 明确不做

- 不在这一阶段自研 VM 编排或写 eBPF
- 不为了「对标」而把 Postgres 换成分片集群（单机够用很多年）
- 不在阶段 B 的调度器落地前，把提醒说成「不依赖设备在线」
