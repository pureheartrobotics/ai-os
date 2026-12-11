/**
 * Charm M1 · 硬件配置
 *
 * 一块 ESP32-S3 挂件：按住侧键说话，云端回答，喇叭出声，小屏显示状态。
 *
 * 引脚按 docs/m1-bom.md 分配。改硬件时只改这一个文件。
 */
#pragma once

// ---------- 服务器 ----------
// 直连 IP 而不是域名：大陆地域的 80/443 绑域名需要 ICP 备案，未备案时阿里云
// 会在网络层拦掉带域名的请求。IP 不受此限制，TLS 校验靠嵌入的自签证书完成。
#define CHARM_HOST "120.24.93.213"
#define CHARM_PORT 443
#define CHARM_PATH "/xiaozhi/v1/"

// 配网时填这两个；正常使用时烧进固件。
#define WIFI_SSID "YOUR_WIFI_SSID"
#define WIFI_PASS "YOUR_WIFI_PASSWORD"

// 设备令牌：由网页「设置 › 配对新设备」生成，只有一次显示机会。
// 不是 OWNER_TOKEN —— 那个是给人登录网页用的。
#define DEVICE_TOKEN "PASTE_DEVICE_TOKEN_HERE"
#define DEVICE_ID "m1-0001"

// ---------- 屏幕 ST7789（SPI2）----------
#define LCD_SCLK 12
#define LCD_MOSI 11
#define LCD_CS 10
#define LCD_DC 9
#define LCD_RST 14
#define LCD_BL 13
#define LCD_W 240
#define LCD_H 240

// ---------- 麦克风 INMP441（I2S0 收）----------
#define MIC_SCK 5
#define MIC_WS 4
#define MIC_SD 6
#define I2S_MIC_PORT I2S_NUM_0

// ---------- 功放 MAX98357A（I2S1 发）----------
#define SPK_BCLK 16
#define SPK_LRC 17
#define SPK_DIN 15
#define I2S_SPK_PORT I2S_NUM_1

// ---------- 其它 ----------
#define BTN_TALK 0   // 内部上拉，按下为低；同时是 BOOT，别在上电时按住
#define LED_STATUS 38

// ---------- 音频参数 ----------
// 上行 16 kHz / 下行 24 kHz：与网关的 Opus 配置一致，改这里必须同步改网关。
#define UPLINK_RATE 16000
#define DOWNLINK_RATE 24000
#define FRAME_MS 60
#define UPLINK_SAMPLES (UPLINK_RATE * FRAME_MS / 1000)   // 960
#define DOWNLINK_SAMPLES (DOWNLINK_RATE * FRAME_MS / 1000) // 1440
