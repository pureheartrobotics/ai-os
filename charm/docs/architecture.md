# Charm · 架构（最小原型）

```text
[口袋设备 / 手机模拟客户端]
        |  HTTPS
        v
[Charm Cloud API]  ← 本仓库 charm/server
   ├─ Session / User workspace
   ├─ Memory (markdown)
   ├─ DeepSeek Chat (+ web_search / read_url)
   ├─ DeepSeek ASR / TTS
   └─ Connectors + Approval gate
        |
        v
[DeepSeek Open Platform]
```

## 设计原则（对齐 Muse）

1. **设备无脑**：硬件只采集语音/图片、播报、展示状态；推理与工具在云端。
2. **每用户隔离**：用户数据落在 `data/users/<id>/`，互不可见（日后换成 per-user VM）。
3. **连接器不直连外网密钥**：写操作先过审批；原型里用进程内审批队列模拟 Sentinel。
4. **记忆是文件**：`profile.md`、`memory.md` 可人工编辑，组装进 system prompt。

## API 面（设备契约）

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/health` | 探活 |
| POST | `/v1/users/{id}/chat` | 文本回合 |
| POST | `/v1/users/{id}/voice` | 语音回合（wav/opus → 文本+可选 TTS） |
| GET | `/v1/users/{id}/memory` | 读记忆 |
| PUT | `/v1/users/{id}/memory` | 写记忆 |
| GET | `/v1/users/{id}/approvals` | 待审批 |
| POST | `/v1/users/{id}/approvals/{aid}` | 批准/拒绝 |

请求头：`X-Charm-User` 可省略（与路径 `id` 一致时）；`Authorization: Bearer <可选本地令牌>` 预留。

## 一回合（语音）

```text
audio → ASR → 文本
文本 + memory → DeepSeek（可 server_tool 搜索）
若模型请求 connector.write → 挂起审批，回复「已记下，待你确认」
否则 → 更新 memory（可选）→ TTS → 返回 audio + text
```

## 目录布局

```text
charm/data/users/<user_id>/
  profile.md
  memory.md
  sessions.jsonl
  notes/
  approvals.json
```

## 下一阶段

- 每用户 Linux VM / 容器（工具与浏览器进沙箱）
- 真连接器（Gmail、日历）+ 设备端审批 UI
- 设备固件对接本 API（与桌面按钮固件分仓库或分目录）
