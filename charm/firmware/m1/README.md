# Charm M1 固件

ESP32-S3 挂件：按住侧键说话，云端回答，喇叭出声，小屏显示三态。

**已编译通过**（1.2 MB / 38%，`huge_app` 分区）。**未在真机上跑过**——没有板子。

## 为什么用 IP + 自签证书

```
设备 → https://120.24.93.213   （不经过域名）
```

大陆地域的 80/443 绑域名需要 ICP 备案，未备案时阿里云在网络层拦掉带域名的请求
（返回 `Non-compliance ICP Filing`）。但**备案拦的是域名，不是 IP**；TLS 校验的是
**证书**，不是域名。所以把服务器那张自签证书嵌进固件当受信任根，设备就能直连 IP。

证书在 `server_cert.h`。服务器换证书时必须重新生成并重烧，否则设备连不上。

代价：换机器或换证书就要重烧固件。备案下来后可以改回域名 + Let's Encrypt，
那时证书会自动续期，不再需要重烧。

## 文件

| 文件 | 作用 |
| --- | --- |
| `config.h` | 引脚、WiFi、设备令牌。改硬件只改这里 |
| `ws.h` | WebSocket 客户端 + TLS，自己实现以控制证书校验 |
| `server_cert.h` | 服务器证书（生成：`ssh ailc 'cat /etc/nginx/ssl/charm.crt'`） |
| `m1.ino` | 主循环：按键、采集、编解码、屏幕 |
| `build.sh` | 编译/烧录脚本 |

## 编译

```bash
# 依赖（一次性）
arduino-cli core install esp32:esp32@3.1.1     # 4.x 换了 I2S API，这份代码用 3.x
arduino-cli lib install esp32_opus TFT_eSPI

./build.sh                    # 编译
./build.sh --upload /dev/ttyACM0   # 烧录
```

TFT_eSPI 的引脚通过编译标志传入（见 `build.sh`），**不改库里的 `User_Setup.h`**：
改库会让编译结果依赖那台机器的库状态，换台机器就复现不了。

## 烧之前要改的

`config.h` 里三处：

```c
#define WIFI_SSID "YOUR_WIFI_SSID"
#define WIFI_PASS "YOUR_WIFI_PASSWORD"
#define DEVICE_TOKEN "PASTE_DEVICE_TOKEN_HERE"   // 网页「设置 › 配对新设备」生成
```

`DEVICE_TOKEN` 是**设备令牌**，不是网页登录用的 `CHARM_OWNER_TOKEN`。前者只有一次显示机会。

## 协议顺序（不能改）

```
hello → listen/start → 按 60 ms 节奏发 Opus 帧 → listen/stop
```

两条容易踩的：

- **必须按真实节奏发**。一秒钟的音频在 50 ms 内推完，服务端 VAD 会误判静音边界。
- **`listen/stop` 必须在最后一帧之后**，否则句尾被切掉。

## 已知未验证

- 真机音频链路（麦克风增益、喇叭音量、AEC 残留）
- 屏幕实际点亮的颜色与方向（`setRotation` 可能要调）
- 功耗：按 BOM 文档峰值约 1.1 A，电脑 USB 口会掉压，要用 5V/1.5A 电源
