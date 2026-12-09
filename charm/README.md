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
| 连接器 | 笔记、提醒；敏感写操作走审批（Sentinel 简化版） |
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

## 文档

- [产品简报](docs/product-brief.md)
- [架构](docs/architecture.md)
- [与 Muse Charm 的能力对照](docs/vs-muse-charm.md)
- [硬件规格（对齐 Charm，独立于桌面按钮）](docs/hardware.md)

## 环境变量

| 变量 | 必需 | 说明 |
| --- | --- | --- |
| `DEEPSEEK_API_KEY` | 是 | DeepSeek Open Platform Key |
| `CHARM_DATA_DIR` | 否 | 默认 `charm/data` |
| `CHARM_MODEL` | 否 | 默认 `deepseek-flash` |
| `CHARM_VOICE_ID` | 否 | TTS 音色，默认 `stella` |
