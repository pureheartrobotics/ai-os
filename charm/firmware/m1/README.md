# Charm M1 固件（ES8311 + NS4150B + 锂电池打样版）

ESP32-S3-N16R8 口袋挂件：按住侧键说话，云端回答，ES8311 + NS4150B 喇叭出声，ST7789 小屏显示图形化状态与电池电量。

硬件 BOM、引脚分配与 PCB/声学打样要求统一见 [`charm/docs/m1-bom.md`](../../docs/m1-bom.md)。

## 联网与 TLS（正式域名 + Let's Encrypt 公共根证书）

```
设备 → wss://charm.phznj.cn/xiaozhi/v1/
```

域名 `charm.phznj.cn` 已完成 ICP 备案并启用 Let's Encrypt 正式证书。固件内嵌官方 **ISRG Root X1 + ISRG Root X2** 公共根证书（`server_cert.h`，有效期至 2035 / 2040 年），服务器每 90 天自动续期证书或未来迁移 IP 均无需重烧固件。

## 文件

| 文件 | 作用 |
| --- | --- |
| `config.h` | 与 `docs/m1-bom.md` 一一对应的全部引脚、音频与服务器默认配置（默认 `charm.phznj.cn`） |
| `es8311.h` | 零外部依赖的 ES8311 I2C 驱动（16 kHz / 16-bit 全双工 I2S 从模式） |
| `ws.h` | 最小 WebSocket + TLS 客户端（使用 `server_cert.h` 校验 Let's Encrypt 证书链） |
| `server_cert.h` | Let's Encrypt 官方根证书包（`ISRG Root X1` + `ISRG Root X2`） |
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

- `host <域名>`：切换服务器域名（默认 `charm.phznj.cn`）
- `path /xiaozhi/<租户id>/v1/`：切换到其他租户的语音网关（默认 `/xiaozhi/v1/` 为默认租户）
- `vol <0-100>`：实时调节 ES8311 音量并保存（默认 75）
- `status`：查看 Wi-Fi、WS、ES8311、电池电压/百分比与充电状态
- `reboot`：重启设备

## 样机回来后只需微调的 3 项（均无需改板）

- **屏幕方向**：若装壳后画面倒置，改 `m1.ino` 里 `tft.setRotation(0..3)`。
- **麦克风增益 / 喇叭音量**：分别改 `es8311.h` 里 `REG14`/`REG16` 和串口 `vol` 命令。
- **低电关机阈值**：按实测电池放电曲线微调 `sampleBattery()` 里的 3.30 V–4.20 V 映射。
