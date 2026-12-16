/**
 * Charm M1 · 硬件配置（打样版：ESP32-S3-N16R8 + ES8311 + NS4150B + 锂电池）
 *
 * 引脚与 docs/m1-bom.md 一一对应（单一来源）。改硬件只改这里。
 */
#pragma once

// ---------- 服务器默认值（均可通过 USB 串口命令写入 NVS 覆盖，免重烧） ----------
// 域名已完成 ICP 备案并启用 Let's Encrypt 正式证书，设备通过嵌入式 ISRG Root X1/X2
// 公共根证书校验 TLS（有效期至 2035/2040，证书自动续期或服务器换 IP 均无需重烧固件）。
#define CHARM_HOST "charm.phznj.cn"
#define CHARM_PORT 443
#define CHARM_PATH "/xiaozhi/v1/"

// 编译期兜底值；量产/打样板回来建议直接用 USB 串口命令写入 NVS：
//   wifi <ssid> <password>
//   token <device_token>
#define WIFI_SSID "YOUR_WIFI_SSID"
#define WIFI_PASS "YOUR_WIFI_PASSWORD"
#define DEVICE_TOKEN "PASTE_DEVICE_TOKEN_HERE"
#define DEVICE_ID "m1-0001"

// ---------- ES8311 控制（I2C0，地址 0x18，CE 接地） ----------
#define I2C_SDA 41
#define I2C_SCL 42
#define ES8311_ADDR 0x18

// ---------- ES8311 音频（I2S0 单总线全双工） ----------
// ADC 与 DAC 共用一组时钟，运行在 16 kHz / 16-bit，MCLK = 256 × Fs = 4.096 MHz。
#define I2S_PORT I2S_NUM_0
#define I2S_MCLK 16
#define I2S_BCLK 17
#define I2S_WS 18
#define I2S_DOUT 8   // ESP32 -> ES8311 DSDIN（放音）
#define I2S_DIN 7    // ES8311 ASDOUT -> ESP32（拾音）

// ---------- NS4150B 功放使能（高有效，硬件必须有 100 kΩ 下拉防爆音） ----------
#define PA_EN 48

// ---------- 屏幕 ST7789VW（SPI2，7 针无 CS 模组：27.78×39.22 mm） ----------
// 排针定义（2.54 mm 1×7P）：1:GND 2:VCC(3V3) 3:SCL 4:SDA 5:RES 6:DC 7:BLK
// 无 CS 脚时 ST7789VW 必须跑 SPI_MODE3（见 build.sh）；
// BLK 脚悬空为亮、拉低灭屏，硬件经 AO3400A NMOS(Q2) 接地：GPIO 13=LOW 亮屏，HIGH 息屏。
#define LCD_SCLK 12
#define LCD_MOSI 11
#define LCD_CS -1
#define LCD_DC 9
#define LCD_RST 14
#define LCD_BL 13
#define LCD_W 240
#define LCD_H 240

// ---------- 交互与状态 ----------
// 侧按说话键走非 Strapping 脚 GPIO 21（GPIO 0 保留给沉板 BOOT 键，避免开机误按进下载模式）。
#define BTN_TALK 21
#define LED_STATUS 38

// ---------- 电池与充电监测 ----------
// VBAT 经 100k/100k（1%）分压接到 ADC1_CH0（GPIO 1）；ESP32-S3 开 Wi-Fi 时只有 ADC1 可用。
#define VBAT_SENSE 1
#define VBAT_DIVIDER 2.0f
#define CHRG_STAT 2  // 接 TP4056 CHRG#（充电时拉低，内部上拉）

// ---------- 音频参数 ----------
// 网关上行吃 16 kHz Opus、下行发 24 kHz Opus；Opus 解码器原生支持将 24 kHz 码流
// 直接解码成 16 kHz PCM（RFC 6716），因此设备端收发统一跑 16 kHz 全双工，无需切时钟。
#define AUDIO_RATE 16000
#define FRAME_MS 60
#define FRAME_SAMPLES (AUDIO_RATE * FRAME_MS / 1000)  // 960
