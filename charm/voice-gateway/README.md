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

小智固件里的 OTA / WebSocket 地址填 `ws://<网关地址>:8790/xiaozhi/v1/`。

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

## 免按键说话（服务端 VAD）

网关自带能量 VAD（`src/vad.mjs`），**不需要设备松手**：

- 设备 `listen/start` 后一直推流即可，网关自己找说话起点（含 320 ms 前置缓冲，避免吃掉第一个字）
- 连续静音约 720 ms 判定说完，自动开始识别、回答
- 只在说话时推进对话，且 Charm 播放期间不触发，避免收进自己的声音
- 设备仍然发 `listen/stop` 也兼容：VAD 已处理过的那一轮不会重复提交
- 单轮上限 60 秒强制收尾，不会挂死

阈值按环境噪声自适应，不需要调参。要关掉（例如设备端已有 VAD）：

```bash
export CHARM_VAD=0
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
完整「hello → listen → 流式回复 → 逐句播放 → 审批入队」链路、错误口令被拒，
以及 **不发 `listen/stop` 时 VAD 自动断句**（含噪声不误触发、超长强制收尾、尾静音裁剪）。

## 已知限制

- VAD 基于能量，不是神经网络：极安静环境下耳语可能进不来，持续底噪很大时会提高阈值。
- 没有 AEC：外放时可能把自己的声音收进去，建议用耳机或开设备端 AEC。
- 打断只丢弃后续句子，正在播的那一帧仍会播完。
- 记忆每轮全量注入 system，长记忆会让首个 token 变慢。
