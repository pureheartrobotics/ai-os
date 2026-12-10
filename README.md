# AI OS

按住桌上的按钮说一句话，你的电脑或手机就替你做，做完念给你听。

- 「现在桌面上开着哪些窗口？」
- 「打开记事本，写一首关于秋天的诗」
- 「把浏览器切到前台，打开 B 站」

按钮只负责听和说，干活的是你的电脑或手机：它读取屏幕上的按钮和输入框，像人一样点击、打字，然后汇报结果。

![AI OS](docs/button.png)

---

## 两种用法

| | 有电脑 | 只用手机 |
| --- | --- | --- |
| 按钮连到 | 电脑 | 手机 |
| 谁执行 | Windows 桌面 | 手机 App |
| 结果在哪念 | 按钮 | 按钮 |

也可以不用按钮，直接在手机上点悬浮球说话。

---

## 电脑版

### 准备

- Windows 10 / 11
- Python 3.10 或更新
- 一个 DeepSeek API Key（按用量付费，用你自己的账户）

### 安装

```sh
pip install ai-os-desktop
```

装好后先运行检查：

```sh
ai-os hello
```

它会逐项告诉你这台电脑准备到哪一步了，以及下一步该做什么：

```
AI OS 能替你操作 Windows：按 Ctrl+Alt+Space 说一句话，
它读取屏幕、点击、输入，再把结果念出来。

检查这台电脑：
  ✓ DeepSeek API Key：已设置并能用
  ✗ 麦克风：语音输入需要麦克风。检查 Windows 设置 › 隐私 › 麦克风…
  ✓ 快捷键 Ctrl+Alt+Space：可用

已完成 2/3。
```

### 开始用

```sh
ai-os key                # 第一次用：引导申请 DeepSeek API Key
ai-os service start      # 启动后台助手
ai-os service enable     # 可选：登录 Windows 后自动启动
```

之后在任何程序里按 **Ctrl+Alt+Space** 说话。按 **Ctrl+Alt+Esc** 随时停止。

### 常用命令

| 命令 | 作用 |
| --- | --- |
| `ai-os hello` | 检查准备状态 |
| `ai-os key` | 设置 API Key |
| `ai-os service start` / `stop` / `restart` | 启动 / 停止 / 重启后台助手 |
| `ai-os service status` | 查看状态 |
| `ai-os service logs` | 查看日志位置 |
| `ai-os service disable` | 取消开机自启 |

---

## D老师（口袋 Agent）

与桌面按钮独立的产品线：对齐 Muse Charm 技术路线（设备做入口，云端跑个人 Agent），模型用 DeepSeek。界面与对话里自称「D老师」；代码目录与已发布地址仍为 `charm`。最小原型在 [`charm/`](charm/)。

## 桌面按钮

桌上放一个运行开源[小智固件](https://github.com/78/xiaozhi-esp32)的 ESP32-S3 设备，按住说话，由电脑或手机执行，结果在按钮上念出来。

用 USB 线把按钮插到电脑上，然后：

```sh
pip install "ai-os-desktop[device]"
ai-os button setup
```

跟着提示走，一共 6 步，约 2 分钟。完整说明见[桌面按钮使用说明书](docs/desk-button-manual.md)。

### 让按钮连手机（不用电脑）

1. 手机装好 AI OS（见下）
2. 手机上打开「桌面按钮」→「开启手机上的按钮服务」，记住显示的地址
3. 电脑上运行 `ai-os button setup --keep-firmware`，把按钮的服务器地址填成手机那个

之后按钮连上同一 WiFi 下的手机就能用，不依赖电脑。

---

## 手机版（Android）

### 安装

从 [Releases](../../releases) 下载最新的 APK 安装。需要在系统里允许「安装未知来源应用」。

### 首次设置

打开 App，顶部会显示一条引导，只讲当前该做哪一步：

1. **填 API Key** — 点「去申请 API Key」会打开 DeepSeek 开放平台，填好后保存
2. **打开无障碍服务** — 点按钮跳到系统设置。Android 13 及以上需要先在 设置 › 应用 › AI OS 右上角菜单里选「允许受限设置」
3. **允许麦克风** — 点按钮允许

三步都变绿后显示「一切就绪」，点屏幕边上的蓝色 **AI** 悬浮球说一句话试试。

悬浮球可以拖到顺手的位置，松手后会记住。

### 荣耀 / 华为手机

系统会清理后台应用，可能把无障碍服务一起关掉。安装后到 **设置 › 电池 › 应用耗电管理 › AI OS**，允许后台活动、允许自启动、电量使用情况选「不限制」。

如果无障碍服务被关掉，按钮会直接告诉你「手机的 AI OS 无障碍服务被系统关了」，而不是悄悄失灵。

### 能做什么

打开应用、点按钮、输入文字、滚动、返回、截图看屏幕、语音追问。发送消息、付款、删除、拨打电话等操作会先语音确认。

---

## 费用与隐私

- 语音识别、理解、朗读都直接调用你自己的 DeepSeek 账户，按用量付费，不经过任何中间服务。用量在 [DeepSeek 开放平台](https://platform.deepseek.com/usage) 查看。
- API Key 只保存在你自己的设备上（电脑在 `%LOCALAPPDATA%\ai-os\.env`，手机在 App 私有目录），不参与备份，不上传。
- 电脑上的按钮和电脑之间只在你家的局域网里通信；手机上同理。
- 屏幕内容只在你下达指令时发送给你配置的模型服务。

## 环境要求

- **电脑版**：Windows 10/11，Python 3.10+
- **手机版**：Android 8.0 及以上（`minSdk 26`）
- **桌面按钮**：ESP32-S3（N16R8）开发板 + INMP441 麦克风 + MAX98357A 功放 + 4Ω 3W 喇叭 + MX 轴，接线见[说明书](docs/desk-button-manual.md)

## 反馈

用[Issues](../../issues)报告问题。请说明：设备型号、系统版本、你说的话、发生了什么。

## 许可

MIT
