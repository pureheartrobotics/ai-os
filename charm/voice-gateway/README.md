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
- 设备仍然发 `listen/stop` 也兼容：VAD 已处理过的那一轮不会重复提交
- 单轮上限 60 秒强制收尾，不会挂死

阈值按环境噪声自适应，不需要调参。要关掉（例如设备端已有 VAD）：

```bash
export CHARM_VAD=0
```

## 外放不打断自己（半双工 + 回声过滤）

没有设备端 AEC 时，喇叭的声音会被麦克风收回去，造成「自己回答自己」。网关做两层防护：

1. **半双工**：下行音频按 60 ms 一帧、实时节奏发（等于设备播放时长），外加 280 ms 尾巴。
   这段窗口里 VAD 完全不推进，麦克风录到的内容直接丢弃。
2. **回声过滤**：识别结果与「最近 90 秒内说过的句子」比对（去标点后比较）：
   - 与我们刚说的某句**完全一致**且不少于 4 个字 → 判为回声
   - 包含关系或二元组重合度 ≥ 0.6，且至少 6 个字 → 判为回声
   判定为回声时只回一条空 `stt`，不进大模型、不消耗额度。

短于 4 个字的回应（「好的」「确认」）永远不做回声判定，正常说话不会被误杀。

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
**自己的话被收回来时不会二次回答**（半双工窗口 + 文本回声判定）。

## 已知限制

- 半双工意味着**不能打断**：Charm 说话时你说话它听不见，等它说完再说。
- VAD 基于能量，不是神经网络：极安静环境下耳语可能进不来，持续底噪很大时会提高阈值。
- 回声过滤只比对最近 90 秒、最多 8 句；更早的重复内容仍可能被当成新输入。
- 你说的话恰好与 Charm 刚才说的一字不差且超过 4 个字时，会被当成回声忽略（例如复述给它听）。
- 记忆每轮全量注入 system，长记忆会让首个 token 变慢。
