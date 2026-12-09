# Charm 语音网关（小智协议）

让小智（xiaozhi-esp32）设备直接连 Charm：**设备说，DeepSeek 想，设备说回来**。
上行 Opus 16 kHz，下行 Opus 24 kHz，按句流式播放，说完第一句就能听到，不必等整段回复。

## 为什么是独立服务

小智的流式语音是长连接 WebSocket。我们现在发布的网页托管只跑无服务器函数，接不了长连接，所以网关单独部署。

```text
小智设备 ──WS(/xiaozhi/v1/)──> Charm 语音网关 ──SSE──> DeepSeek chat
                                      │  └──HTTP──> DeepSeek ASR / TTS
                                      └──HTTP(X-Charm-Internal)──> Charm 应用内部接口（记忆、审批、限流）
```

## 跑起来

```bash
cd charm/voice-gateway
npm install

export DEEPSEEK_API_KEY=sk-...
export CHARM_API_BASE=https://charm.apps.grok.bot
export CHARM_INTERNAL_TOKEN=<与网页应用同一个值>
export CHARM_DEVICE_TOKEN=<设备连接用的口令>
export CHARM_DEFAULT_USER_KEY=prod_xxxxxxxx      # 见下方「设备归属」
npm start                                        # ws://0.0.0.0:8790/xiaozhi/v1/
```

或者用容器（推荐，省掉装 Node）：

```bash
cd charm/voice-gateway
cp .env.example .env      # 填好里面的四个必填项
docker compose up -d --build
curl http://127.0.0.1:8790/health
```

小智固件里的 OTA / WebSocket 地址填 `ws://<网关地址>:8790/xiaozhi/v1/`。

## 启动自检

网关启动前会检查配置，**缺关键变量直接退出（exit 1）并在 stderr 写明原因**，
而不是以「看起来在跑、实际每个设备都被拒」的半死状态启动——后者在口袋设备上最难排查。

```bash
npm run preflight    # 只检查，不启动
```

检查项：

| 变量 | 缺失时 | 说明 |
| --- | --- | --- |
| `DEEPSEEK_API_KEY` | 退出 | 识别、回答、朗读都要用 |
| `CHARM_API_BASE` | 退出 | 要带 `http(s)://`，不要带结尾斜杠和路径 |
| `CHARM_INTERNAL_TOKEN` | 退出 | 至少 16 位，与网页应用同一个值 |
| `CHARM_DEVICE_TOKEN` | **仅警告** | 不设则任何知道地址的设备都能连；公网务必设置 |
| `CHARM_DEFAULT_USER_KEY` 或任一 `CHARM_USER_KEY_*` | 退出 | 没有设备归属就没法选记忆库 |

本地调试要绕过自检时：`CHARM_SKIP_PREFLIGHT=1`。

## 运行时行为

- `GET /health` 返回 `{ok, vad, aec, has_deepseek_key, upstream, uptime_s}`，容器健康检查用它
- `SIGTERM` / `SIGINT` 会先给每个设备发 `1001 going away`，再关闭监听，最后退出码 0
- 端口默认 `0.0.0.0:8790`（设备要直连；建议放在内网或反向代理后面）

## 设备归属

每个设备读自己的用户键：

```bash
export CHARM_USER_KEY_aa_bb_cc_dd_ee_ff=prod_xxxxxxxx   # 位号取自 Device-Id，非字母数字换成 _
```

找不到映射时回落到 `CHARM_DEFAULT_USER_KEY`；两者都没有就拒绝连接（`1011`）。
用户键就是网页应用里 `workspaceKey()` 算出来的那个值，同一个账号两边共享记忆与待办。

## 网页应用侧需要设置

| 变量 | 作用 |
| --- | --- |
| `CHARM_INTERNAL_TOKEN` | 网关调用内部接口的口令；不设则内部接口一律 503 |

内部接口在 `charm/app/api/internal/voice.js`，只有带 `X-Charm-Internal` 且与口令一致的请求才会被处理。

网关每轮把识别到的原话作为 `q` 传给 `action=context`，应用只回「稳定核心 + 当轮相关」两段记忆，
所以记忆再长也不会拖慢首个 token。

## 记忆按需注入

长期记忆不再整块塞进 system prompt，而是在 `charm/app/lib/memory.mjs` 里分两段：

| 段 | 内容 | 作用 |
| --- | --- | --- |
| **核心**（≤ 420 字） | 置顶条目 + 最早的若干条，与问题无关、每轮完全相同 | 字节不变，DeepSeek 前缀缓存能一直命中 |
| **相关**（≤ 520 字，最多 8 条） | 与本轮原话词面重合的条目，按 idf 加权排序 | 只带这一轮真正用得上的细节 |

细节规则：

- 全库都出现的词（比如每条都写「琐事」）权重被压到接近零，不会把无关条目拉进来
- 问题里出现数字（日期、时间、序号）时，数字对不上的条目不选
- 标 `[[pin]]` 的条目永远进核心段
- 结果只保留与最佳匹配差距在 50% 以内的条目，宁可少给

实测：10 KB 的记忆文件，单轮注入约 600 字（约 6%）。

## 写入前先总结

口述原话不会直接入库。`charm/app/lib/memory-distill.mjs` 在确认写入时做三件事：

1. **去口头语**：剥掉「嗯、那个、帮我记一下」这类词，留下事实本身
2. **去重**：「我对花生过敏」说三遍也只存一条；带新增细节的重复（「用户叫小林」→「用户叫小林，住在上海」）
   原地替换，不会并列堆两条
3. **限量**：超过 200 条时淘汰最旧的未置顶条目，`[[pin]]` 的永远保留

配置了 DeepSeek Key 时，还会先让模型把口述压成一条不超过 24 字的事实；模型不可用或
返回异常就走上面这套确定性规则，**写入不会因为这一步失败**。

## 免按键说话（服务端 VAD）

网关自带能量 VAD（`src/vad.mjs`），**不需要设备松手**：

- 设备 `listen/start` 后一直推流即可，网关自己找说话起点（含 320 ms 前置缓冲，避免吃掉第一个字）
- 连续静音约 720 ms 判定说完，自动开始识别、回答
- 设备仍然发 `listen/stop` 也兼容：VAD 已处理过的那一轮不会重复提交
- 单轮上限 60 秒强制收尾，不会挂死

阈值按环境噪声自适应，不需要调参。要关掉（例如设备端已有 VAD）：

```bash
export CHARM_VAD=0
```

## 可以打断（WebRTC AEC3 回声消除）

设备外放时，喇叭声会被麦克风收回去。网关用 **WebRTC AEC3**（编译成 WASM，`src/aec.mjs`）
把自己发出去的音频当作参考信号，从麦克风信号里抵消掉，于是：

- Charm 说话时**仍然在听**
- 你插话，网关立刻停掉当前回答（`tts stop`），把你这句接上
- 停播是逐帧生效的：正在合成的那句也会立刻中断，不会等它播完

AEC 用 `@ai-ecoverse/wasm-webrtc-audio-processing`（AEC3 + 噪声抑制），16 kHz 原生，
不依赖设备端有没有 AEC 能力。

### 保底：半双工

如果某台设备的喇叭/麦克风耦合太强、AEC 抵消不干净（表现为它老是被自己打断），
可以关掉 AEC 退回安全模式：

```bash
export CHARM_AEC=0
```

这时网关不说话时只听、说话时不听，代价是**不能打断**。另外还有第二层文本兜底：
识别结果与「最近 90 秒说过的句子」比对（去标点后）——

- 与我们刚说的某句**完全一致**且不少于 4 个字 → 判为回声
- 包含关系或二元组重合度 ≥ 0.6，且至少 6 个字 → 判为回声

判为回声只回一条空 `stt`，不进大模型、不消耗额度。短于 4 个字的回应（「好的」「确认」）
永远放过，正常说话不会被误杀。

## 到点主动出声

网关每 `CHARM_REMINDER_POLL_MS`（默认 30 秒）向应用领取一次到期提醒并直接播报，
不需要用户先开口。

- **只播一次**：领取走单条 `UPDATE ... RETURNING`，多个网关并存也只有一个能拿到
- **不插话**：设备在说话、用户在说话、我们的回答还在播时，这一轮跳过（下轮再试），
  不排队也不打断
- **不念过期**：超过 6 小时的旧提醒不补播；10 分钟宽限期内仍会响（掉线重连那种）
- 播报走和正常回答相同的逐句 TTS 链路，因此也能被「插话」打断

提醒要能被主动播报，`when` 必须是明确时间（`YYYY-MM-DD` 或 `YYYY-MM-DD HH:MM`）；
「周五晚上」这种只会存下来、不会响。

```bash
CHARM_REMINDER_POLL_MS=30000   # 设为 0 关闭
```

## 一轮对话在小智侧的时序

```text
设备 hello              → 网关 hello（transport websocket, 24 kHz 下行）
设备 listen/start       → 开始收 Opus，逐帧解码
设备 listen/stop        → 解码成 WAV → DeepSeek ASR
      ─────────────────────────────────────────
网关 stt                → 设备显示识别结果
网关 tts/start          → 进入说话状态
网关 tts/sentence_start → 字幕逐句出现
网关 二进制 Opus 帧     → 逐句播放（第一句生成完就发）
网关 tts/stop
```

识别结果若是「确认 / 取消」，网关直接处理最近一条待确认项，不再走大模型。

## 已验证

`npm test` 覆盖：60 ms 帧编解码、WAV 头、重采样、分句、机器指令过滤（不会被念出来）、
完整「hello → listen → 流式回复 → 逐句播放 → 审批入队」链路、错误口令被拒、
**不发 `listen/stop` 时 VAD 自动断句**（含噪声不误触发、超长强制收尾、尾静音裁剪）、
**AEC 抵消自己播放的音频但保留人声**、**说话时插话能立刻打断并接上新问题**、
关掉 AEC 时**自己的话被收回来不会二次回答**、`/health` 探活与 404、
**缺配置时拒绝启动**、配置自检的 11 种情况、
**到期提醒会被主动播报且只播一次**、**回答播放期间不插入提醒**。

> 容器相关：`Dockerfile` / `docker-compose.yml` 已按 `npm ci --omit=dev` + 非 root + 健康检查写好，
> 但**当前开发机没有 Docker，镜像未实际构建验证**。已用等价方式验证：只拷贝镜像里会有的
> `src/` + `node_modules`（`npm ci --omit=dev` 装出的）就能正常启动、`/health` 返回 200、
> 健康检查命令退出码 0、`SIGTERM` 干净退出且退出码 0。

## 已知限制

- AEC 需要「我们发出去的」和「麦克风收到的」时间大致对齐。网关按真实播放节奏发帧，
  但设备自身的缓冲延迟要靠 AEC3 自己估计；耦合太强的设备建议 `CHARM_AEC=0`。
- VAD 基于能量，不是神经网络：极安静环境下耳语可能进不来，持续底噪很大时会提高阈值。
- 回声文本过滤只比对最近 90 秒、最多 8 句；更早的重复内容仍可能被当成新输入。
- 你说的话恰好与 Charm 刚才说的一字不差且超过 4 个字时，会被当成回声忽略（例如复述给它听）。
- 打断会丢掉当前回答的剩余部分，不会「说完这句再停」。
- 记忆每轮全量注入 system，长记忆会让首个 token 变慢。
