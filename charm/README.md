# Charm（工作名）

口袋个人 Agent 客户端 + 云端运行时。技术路线对齐 Meta Muse Charm：**设备只做入口，大脑在云端**；模型换成 **DeepSeek**。

与仓库里的 **AI OS 桌面按钮** 是两条产品线，互不共用硬件 BOM。

## 最小原型（本目录）

已实现：

| 能力 | 说明 |
| --- | --- |
| 每用户工作区 | `data/users/<user_id>/` 隔离记忆与会话（Secure VM 的本地简化） |
| DeepSeek 对话 | `deepseek-flash` + 可选联网搜索 / 读链接 |
| 语音 | DeepSeek ASR 进、TTS 出 |
| 记忆 | `profile.md` / `memory.md`，每轮注入 system |
| 连接器 | 笔记、提醒；敏感写操作走审批（Sentinel 简化版） |
| 设备 API | HTTP，供日后口袋硬件对接 |
| 手机 Web 壳 | `charm/web`：按住说话 / 打字 / 审批（同域由 API 托管） |

未做（有意留给下一阶段）：真实每用户云 VM、5G、指纹、真机 OLED 角色 UI、邮箱/日历真连接器。

## 快速跑起来

```bash
cd charm/server
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
export DEEPSEEK_API_KEY=sk-...
uvicorn charm_agent.main:app --reload --port 8787
```

手机或浏览器打开 **`http://<这台机器局域网IP>:8787/`**（假 Charm 客户端）。  
API 文档仍在 `http://127.0.0.1:8787/docs`。

另开终端：

```bash
cd charm/server && source .venv/bin/activate
python ../scripts/smoke_demo.py
```

> 手机访问需同一 Wi‑Fi；麦克风只在 HTTPS 或 localhost 下稳定可用。本机可用，外网调试请自行加反向代理 / tunnel。

## 文档

- [产品简报](docs/product-brief.md)
- [架构](docs/architecture.md)
- [硬件规格（对齐 Charm，独立于桌面按钮）](docs/hardware.md)

## 环境变量

| 变量 | 必需 | 说明 |
| --- | --- | --- |
| `DEEPSEEK_API_KEY` | 是 | DeepSeek Open Platform Key |
| `CHARM_DATA_DIR` | 否 | 默认 `charm/data` |
| `CHARM_MODEL` | 否 | 默认 `deepseek-flash` |
| `CHARM_VOICE_ID` | 否 | TTS 音色，默认 `stella` |
