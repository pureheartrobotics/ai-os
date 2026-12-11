# Charm M1 固件（ES8311 + NS4150B + 锂电池打样版）

ESP32-S3-N16R8 口袋挂件：按住侧键说话，云端回答，ES8311 + NS4150B 喇叭出声，ST7789 小屏显示图形化状态与电池电量。

硬件 BOM、引脚分配与 PCB/声学打样要求统一见 [`charm/docs/m1-bom.md`](../../docs/m1-bom.md)。

## 为什么用 IP + 自签证书

```
设备 → wss://120.24.93.213/xiaozhi/v1/   （不经过域名）
```

大陆地域的 80/443 绑域名需要 ICP 备案，未备案时阿里云在网络层拦掉带域名的请求（返回 `Non-compliance ICP Filing`）。但**备案拦的是域名，不是 IP**；TLS 校验的是证书，不是域名。所以把服务器自签证书嵌进 `server_cert.h` 当受信任根，设备就能直连 IP。

备案通过切换 Let's Encrypt 后，可改成域名并去掉自签根证书。

## 文件

| 文件 | 作用 |
| --- | --- |
| `config.h` | 与 `docs/m1-bom.md` 一一对应的全部引脚、音频与服务器默认配置 |
| `es8311.h` | 零外部依赖的 ES8311 I2C 驱动（16 kHz / 16-bit 全双工 I2S 从模式） |
| `ws.h` | 最小 WebSocket + TLS 客户端（钉住自签 CA 证书） |
| `server_cert.h` | 服务器证书（生成：`ssh ailc 'cat /etc/nginx/ssl/charm.crt'`） |
| `m1.ino` | 主循环：按键防抖、全双工 I2S + Opus、NS4150B 防爆音控制、电量采集、图形屏、NVS 串口配网 |
| `build.sh` | 编译 / 烧录脚本（通过编译标志传 TFT_eSPI 引脚，不改本机库文件） |

## 编译与烧录

```bash
# 依赖（一次性）
arduino-cli core install esp32:esp32@3.1.1     # 4.x 换了 I2S API，这份代码用 3.x
arduino-cli lib install esp32_opus TFT_eSPI

./build.sh                          # 仅编译验证
./build.sh --upload /dev/ttyACM0    # 编译并经原生 USB-C 烧录
```

## 样机回来后的首次配网（免重编译）

板子插 USB-C 烧完固件后，用 115200 波特率打开串口，依次输入（自动写入 NVS 掉电不丢）：

```text
wifi <你的WiFi名> <你的WiFi密码>
token <网页「设置 › 配对新设备」生成的设备令牌>
```

其他串口命令：

- `path /xiaozhi/<租户id>/v1/`：切换到其他租户的语音网关（默认 `/xiaozhi/v1/` 为默认租户）
- `vol <0-100>`：实时调节 ES8311 音量并保存（默认 75）
- `status`：查看 Wi-Fi、WS、ES8311、电池电压/百分比与充电状态
- `reboot`：重启设备

## 样机回来后只需微调的 3 项（均无需改板）

- **屏幕方向**：若装壳后画面倒置，改 `m1.ino` 里 `tft.setRotation(0..3)`。
- **麦克风增益 / 喇叭音量**：分别改 `es8311.h` 里 `REG14`/`REG16` 和串口 `vol` 命令。
- **低电关机阈值**：按实测电池放电曲线微调 `sampleBattery()` 里的 3.30 V–4.20 V 映射。
