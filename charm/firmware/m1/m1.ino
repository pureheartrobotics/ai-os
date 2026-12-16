/**
 * Charm M1 · 固件（打样版：ESP32-S3-N16R8 + ES8311 + NS4150B + 锂电池）
 *
 * 按住侧键说话 → ES8311 16 kHz I2S 拾音 → Opus 编码上行 → 云端回答 →
 * Opus 直接解成 16 kHz PCM → ES8311 DAC → NS4150B 功放出声，屏幕显示状态与电量。
 *
 * 协议顺序不能改：hello → listen/start → 按 60 ms 节奏发帧 → listen/stop。
 * 一秒钟的音频在 50 ms 内推完，服务端 VAD 会误判静音边界；listen/stop 早于最后一帧
 * 则会切掉句尾。
 */
#include <Preferences.h>
#include <TFT_eSPI.h>
#include <WiFi.h>
#include <driver/i2s.h>
#include <opus.h>

#include "config.h"
#include "es8311.h"
#include "server_cert.h"
#include "ws.h"

enum State {
  ST_SETUP = 0,
  ST_IDLE = 1,
  ST_LISTEN = 2,
  ST_THINK = 3,
  ST_SPEAK = 4,
  ST_ERROR = 5,
};
static void drawState(State s);

// ---------- NVS 持久化配置（支持 USB 串口免重烧写入） ----------
static Preferences g_prefs;
static String g_wifiSsid;
static String g_wifiPass;
static String g_deviceToken;
static String g_wsHost;
static String g_wsPath;
static int g_volume = 75;

static bool isConfigured() {
  return g_wifiSsid.length() > 0 && g_wifiSsid != "YOUR_WIFI_SSID" &&
         g_deviceToken.length() >= 20 && g_deviceToken != "PASTE_DEVICE_TOKEN_HERE";
}

static void loadConfig() {
  g_prefs.begin("charm", false);
  g_wifiSsid = g_prefs.getString("ssid", WIFI_SSID);
  g_wifiPass = g_prefs.getString("pass", WIFI_PASS);
  g_deviceToken = g_prefs.getString("token", DEVICE_TOKEN);
  g_wsHost = g_prefs.getString("host", CHARM_HOST);
  g_wsPath = g_prefs.getString("path", CHARM_PATH);
  g_volume = g_prefs.getInt("vol", 75);
}

// ---------- 电池监测 ----------
static int g_battPct = -1;
static int g_battMv = 0;
static bool g_charging = false;

static void sampleBattery() {
  uint32_t sum = 0;
  for (int i = 0; i < 8; i++) {
    sum += analogReadMilliVolts(VBAT_SENSE);
  }
  g_battMv = (int)((sum / 8.0f) * VBAT_DIVIDER);
  g_charging = (digitalRead(CHRG_STAT) == LOW);
  // 单节锂电 3.30 V (0%) ~ 4.20 V (100%) 线性映射（无库仑计时的实用近似）
  int pct = (g_battMv - 3300) * 100 / (4200 - 3300);
  if (pct < 0) pct = 0;
  if (pct > 100) pct = 100;
  g_battPct = pct;
}

// ---------- 屏幕（纯图形 + ASCII 标签，避免内置字体缺中文字形导致空白） ----------
static TFT_eSPI tft;
static State g_state = ST_IDLE;

static void drawBatteryBadge(uint16_t bg) {
  const int x = 166;
  const int y = 12;
  tft.fillRect(x - 4, y - 2, 74, 22, bg);
  if (g_battPct < 0) return;

  // 电池外框 + 正极帽
  uint16_t frameColor = (g_battPct <= 15 && !g_charging) ? TFT_RED : TFT_WHITE;
  tft.drawRoundRect(x + 30, y + 2, 30, 14, 2, frameColor);
  tft.fillRect(x + 60, y + 6, 3, 6, frameColor);

  int fillW = (g_battPct * 26) / 100;
  uint16_t fillColor = g_charging ? TFT_CYAN : (g_battPct <= 15 ? TFT_RED : TFT_GREEN);
  if (fillW > 0) tft.fillRect(x + 32, y + 4, fillW, 10, fillColor);

  char buf[8];
  snprintf(buf, sizeof(buf), "%d%%", g_battPct);
  tft.setTextColor(TFT_LIGHTGREY, bg);
  tft.setTextDatum(MR_DATUM);
  tft.drawString(buf, x + 26, y + 9, 2);
}

static void drawState(State s) {
  g_state = s;
  uint16_t bg = 0x0842;  // 深蓝夜色底
  uint16_t ring = TFT_CYAN;
  const char* label = "READY";

  switch (s) {
    case ST_SETUP:
      bg = 0x10A2;
      ring = TFT_YELLOW;
      label = "USB SETUP";
      break;
    case ST_IDLE:
      bg = 0x0842;
      ring = 0x5EBF;
      label = "READY";
      break;
    case ST_LISTEN:
      bg = 0x0986;
      ring = TFT_GREEN;
      label = "LISTENING";
      break;
    case ST_THINK:
      bg = 0x1066;
      ring = 0xFD20;
      label = "THINKING";
      break;
    case ST_SPEAK:
      bg = 0x08A7;
      ring = TFT_CYAN;
      label = "SPEAKING";
      break;
    case ST_ERROR:
      bg = 0x3800;
      ring = TFT_RED;
      label = "OFFLINE";
      break;
  }

  tft.fillScreen(bg);
  drawBatteryBadge(bg);

  // 中心形象光环 + 简洁表情（待命/在听/在想/在说/报错一眼可辨）
  const int cx = LCD_W / 2;
  const int cy = 112;
  tft.drawCircle(cx, cy, 62, ring);
  tft.drawCircle(cx, cy, 60, ring);
  tft.fillCircle(cx, cy, 52, 0x18E5);

  if (s == ST_ERROR) {
    // X 眼
    tft.drawLine(cx - 26, cy - 16, cx - 12, cy - 2, TFT_RED);
    tft.drawLine(cx - 12, cy - 16, cx - 26, cy - 2, TFT_RED);
    tft.drawLine(cx + 12, cy - 16, cx + 26, cy - 2, TFT_RED);
    tft.drawLine(cx + 26, cy - 16, cx + 12, cy - 2, TFT_RED);
    tft.drawLine(cx - 14, cy + 20, cx + 14, cy + 20, TFT_RED);
  } else {
    int eyeR = (s == ST_LISTEN) ? 9 : 7;
    tft.fillCircle(cx - 20, cy - 8, eyeR, TFT_WHITE);
    tft.fillCircle(cx + 20, cy - 8, eyeR, TFT_WHITE);
    if (s == ST_SPEAK) {
      tft.fillRoundRect(cx - 14, cy + 12, 28, 14, 6, ring);
    } else if (s == ST_THINK) {
      tft.fillCircle(cx - 12, cy + 18, 3, ring);
      tft.fillCircle(cx, cy + 18, 3, ring);
      tft.fillCircle(cx + 12, cy + 18, 3, ring);
    } else if (s == ST_LISTEN) {
      tft.fillCircle(cx, cy + 16, 7, ring);
    } else {
      tft.drawFastHLine(cx - 12, cy + 18, 24, ring);
      tft.drawFastHLine(cx - 10, cy + 19, 20, ring);
    }
  }

  // 底部状态文字
  tft.setTextColor(TFT_WHITE, bg);
  tft.setTextDatum(MC_DATUM);
  tft.drawString(label, cx, 204, 4);
}

// ---------- 音频：ES8311 + 单总线全双工 I2S0 + NS4150B 防爆音 ----------
static Es8311 g_codec;
static OpusEncoder* g_enc = nullptr;
static OpusDecoder* g_dec = nullptr;
static int16_t g_pcmIn[FRAME_SAMPLES];
static int16_t g_pcmOut[FRAME_SAMPLES];
static uint8_t g_opusOut[512];

static bool g_paOn = false;
static unsigned long g_paOffAt = 0;

static void setPaEnabled(bool on) {
  if (on == g_paOn) return;
  digitalWrite(PA_EN, on ? HIGH : LOW);
  g_paOn = on;
  if (on) delay(15);  // 给 NS4150B 内部偏置建立时间，消除起音喀哒声
}

static bool audioInit() {
  // 先静音功放，避免 I2S 时钟刚起时发出爆音。
  pinMode(PA_EN, OUTPUT);
  digitalWrite(PA_EN, LOW);
  g_paOn = false;

  i2s_config_t cfg = {};
  cfg.mode = (i2s_mode_t)(I2S_MODE_MASTER | I2S_MODE_TX | I2S_MODE_RX);
  cfg.sample_rate = AUDIO_RATE;
  cfg.bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT;
  cfg.channel_format = I2S_CHANNEL_FMT_ONLY_LEFT;
  cfg.communication_format = I2S_COMM_FORMAT_STAND_I2S;
  cfg.intr_alloc_flags = ESP_INTR_FLAG_LEVEL1;
  cfg.dma_buf_count = 6;
  cfg.dma_buf_len = 256;
  cfg.use_apll = false;
  cfg.tx_desc_auto_clear = true;  // 播放空窗期自动填零，避免循环重复尾音
  cfg.fixed_mclk = AUDIO_RATE * 256;
  cfg.mclk_multiple = I2S_MCLK_MULTIPLE_256;

  if (i2s_driver_install(I2S_PORT, &cfg, 0, nullptr) != ESP_OK) {
    Serial.println("[audio] i2s_driver_install 失败");
    return false;
  }

  i2s_pin_config_t pins = {};
  pins.mck_io_num = I2S_MCLK;
  pins.bck_io_num = I2S_BCLK;
  pins.ws_io_num = I2S_WS;
  pins.data_out_num = I2S_DOUT;
  pins.data_in_num = I2S_DIN;
  if (i2s_set_pin(I2S_PORT, &pins) != ESP_OK) {
    Serial.println("[audio] i2s_set_pin 失败");
    return false;
  }

  // 先起 I2S 提供 MCLK，再初始化 ES8311（ES8311 部分内部逻辑需要有效 MCLK）。
  delay(10);
  if (!g_codec.begin(I2C_SDA, I2C_SCL, ES8311_ADDR)) {
    Serial.println("[audio] ES8311 I2C 未响应（检查 0x18 / SDA41 / SCL42 / AVDD）");
    return false;
  }
  g_codec.setSpeakerVolume(g_volume);
  Serial.printf("[audio] ES8311 就绪（16kHz 全双工，音量 %d%%）\n", g_volume);
  return true;
}

static bool micReadFrame() {
  size_t got = 0;
  size_t want = sizeof(g_pcmIn);
  uint8_t* p = (uint8_t*)g_pcmIn;
  unsigned long deadline = millis() + 500;
  while (got < want && millis() < deadline) {
    size_t n = 0;
    if (i2s_read(I2S_PORT, p + got, want - got, &n, pdMS_TO_TICKS(100)) == ESP_OK) {
      got += n;
    } else {
      return false;
    }
  }
  return got == want;
}

static void spkWrite(const int16_t* pcm, size_t samples) {
  g_paOffAt = 0;
  setPaEnabled(true);
  size_t off = 0;
  size_t want = samples * sizeof(int16_t);
  const uint8_t* p = (const uint8_t*)pcm;
  unsigned long deadline = millis() + 1000;
  while (off < want && millis() < deadline) {
    size_t n = 0;
    if (i2s_write(I2S_PORT, p + off, want - off, &n, pdMS_TO_TICKS(200)) != ESP_OK) return;
    off += n;
  }
}

// ---------- 网络 ----------
static WsClient g_ws;

static void sendHello() {
  const char* hello =
      "{\"type\":\"hello\",\"version\":1,\"transport\":\"websocket\"}";
  g_ws.sendText(hello, strlen(hello));
}

static void sendListen(const char* state) {
  char buf[96];
  snprintf(buf, sizeof(buf),
           "{\"type\":\"listen\",\"state\":\"%s\",\"mode\":\"manual\"}", state);
  g_ws.sendText(buf, strlen(buf));
}

static bool wsConnect() {
  if (!isConfigured()) return false;
  Serial.printf("[net] 连接 %s:%d%s\n", g_wsHost.c_str(), CHARM_PORT, g_wsPath.c_str());
  if (!g_ws.connect(g_wsHost.c_str(), CHARM_PORT, g_wsPath.c_str(), CHARM_SERVER_CERT,
                    g_deviceToken.c_str(), DEVICE_ID)) {
    Serial.printf("[net] 失败: %s\n", g_ws.lastError());
    return false;
  }
  sendHello();
  Serial.println("[net] 已连接");
  return true;
}

static void ensureWifi() {
  if (!isConfigured()) return;
  if (WiFi.status() == WL_CONNECTED) return;
  Serial.printf("[wifi] 连接 %s\n", g_wifiSsid.c_str());
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(true);  // 启用 DTIM 省电，电池待机功耗可降一半以上
  WiFi.begin(g_wifiSsid.c_str(), g_wifiPass.c_str());
  unsigned long deadline = millis() + 20000;
  while (WiFi.status() != WL_CONNECTED && millis() < deadline) delay(200);
  Serial.printf("[wifi] %s\n", WiFi.status() == WL_CONNECTED ? "已连接" : "失败");
}

// ---------- 下行处理 ----------
static void handleMessage(const uint8_t* data, size_t len, bool isBinary) {
  if (isBinary) {
    // 网关下发 24 kHz Opus；16 kHz Opus 解码器原生按 RFC 6716 输出 960 样本 @ 16 kHz。
    int n = opus_decode(g_dec, data, len, g_pcmOut, FRAME_SAMPLES, 0);
    if (n > 0) {
      if (g_state != ST_SPEAK) drawState(ST_SPEAK);
      spkWrite(g_pcmOut, (size_t)n);
    }
    return;
  }

  char tmp[256];
  size_t take = len < sizeof(tmp) - 1 ? len : sizeof(tmp) - 1;
  memcpy(tmp, data, take);
  tmp[take] = 0;

  if (strstr(tmp, "\"type\":\"tts\"") && strstr(tmp, "\"state\":\"start\"")) {
    g_paOffAt = 0;
    setPaEnabled(true);
    drawState(ST_SPEAK);
  } else if (strstr(tmp, "\"type\":\"tts\"") && strstr(tmp, "\"state\":\"stop\"")) {
    // 延迟 180 ms 关功放，等 DMA 缓冲里的尾音完全播完再静音。
    g_paOffAt = millis() + 180;
    drawState(ST_IDLE);
  }
}

// ---------- 一轮对话 ----------
static bool g_talking = false;

static void startTalking() {
  if (g_talking) return;
  if (!isConfigured()) {
    drawState(ST_SETUP);
    Serial.println("[setup] 未配置 Wi-Fi 或设备令牌；通过串口输入 wifi / token 命令配置。");
    return;
  }
  ensureWifi();
  if (!g_ws.connected() && !wsConnect()) {
    drawState(ST_ERROR);
    return;
  }
  // 说话时关闭功放，彻底避免待机底噪或尾音回灌进麦克风。
  g_paOffAt = 0;
  setPaEnabled(false);
  g_talking = true;
  drawState(ST_LISTEN);
  sendListen("start");
  Serial.println("[talk] 开始");
}

static void stopTalking() {
  if (!g_talking) return;
  g_talking = false;
  sendListen("stop");
  drawState(ST_THINK);
  Serial.println("[talk] 结束，等待回复");
}

// ---------- USB 串口配置（写进 NVS，无需重编译） ----------
static String g_serialBuf;

static void printStatus() {
  Serial.println("=== Charm M1 Status ===");
  Serial.printf("  wifi:    %s (%s)\n", g_wifiSsid.c_str(),
                WiFi.status() == WL_CONNECTED ? "connected" : "disconnected");
  Serial.printf("  ws:      %s:%d%s (%s)\n", g_wsHost.c_str(), CHARM_PORT, g_wsPath.c_str(),
                g_ws.connected() ? "connected" : "disconnected");
  Serial.printf("  token:   %s (len=%u)\n",
                g_deviceToken.length() >= 20 ? "configured" : "missing",
                (unsigned)g_deviceToken.length());
  Serial.printf("  codec:   ES8311 %s, vol=%d%%\n",
                g_codec.ready() ? "ok" : "error", g_volume);
  Serial.printf("  battery: %d mV (%d%%)%s\n", g_battMv, g_battPct,
                g_charging ? " [CHARGING]" : "");
}

static void handleSerialLine(String line) {
  line.trim();
  if (line.length() == 0) return;

  if (line == "status") {
    printStatus();
    return;
  }
  if (line == "reboot") {
    Serial.println("[sys] rebooting...");
    delay(100);
    ESP.restart();
    return;
  }
  if (line.startsWith("wifi ")) {
    int sp = line.indexOf(' ', 5);
    if (sp < 0) {
      Serial.println("用法: wifi <ssid> <password>");
      return;
    }
    g_wifiSsid = line.substring(5, sp);
    g_wifiPass = line.substring(sp + 1);
    g_prefs.putString("ssid", g_wifiSsid);
    g_prefs.putString("pass", g_wifiPass);
    Serial.printf("[setup] 已保存 Wi-Fi: %s\n", g_wifiSsid.c_str());
    WiFi.disconnect();
    ensureWifi();
    if (wsConnect()) drawState(ST_IDLE);
    return;
  }
  if (line.startsWith("token ")) {
    g_deviceToken = line.substring(6);
    g_deviceToken.trim();
    g_prefs.putString("token", g_deviceToken);
    Serial.printf("[setup] 已保存设备令牌 (len=%u)\n", (unsigned)g_deviceToken.length());
    g_ws.close();
    ensureWifi();
    if (wsConnect()) drawState(ST_IDLE);
    return;
  }
  if (line.startsWith("host ")) {
    g_wsHost = line.substring(5);
    g_wsHost.trim();
    g_prefs.putString("host", g_wsHost);
    Serial.printf("[setup] 已保存域名: %s\n", g_wsHost.c_str());
    g_ws.close();
    if (wsConnect()) drawState(ST_IDLE);
    return;
  }
  if (line.startsWith("path ")) {
    g_wsPath = line.substring(5);
    g_wsPath.trim();
    g_prefs.putString("path", g_wsPath);
    Serial.printf("[setup] 已保存网关路径: %s\n", g_wsPath.c_str());
    g_ws.close();
    if (wsConnect()) drawState(ST_IDLE);
    return;
  }
  if (line.startsWith("vol ")) {
    int v = line.substring(4).toInt();
    if (v < 0) v = 0;
    if (v > 100) v = 100;
    g_volume = v;
    g_prefs.putInt("vol", g_volume);
    g_codec.setSpeakerVolume(g_volume);
    Serial.printf("[audio] 音量已设 %d%%\n", g_volume);
    return;
  }

  Serial.println("支持命令: status | wifi <ssid> <pass> | token <tok> | host <domain> | path </xiaozhi/v1/> | vol <0-100> | reboot");
}

static void pollSerial() {
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      if (g_serialBuf.length() > 0) {
        handleSerialLine(g_serialBuf);
        g_serialBuf = "";
      }
    } else if (g_serialBuf.length() < 256) {
      g_serialBuf += c;
    }
  }
}

void setup() {
  Serial.begin(115200);
  delay(300);

  loadConfig();

  pinMode(BTN_TALK, INPUT_PULLUP);
  pinMode(CHRG_STAT, INPUT_PULLUP);
  pinMode(LED_STATUS, OUTPUT);
  analogReadResolution(12);
  analogSetPinAttenuation(VBAT_SENSE, ADC_11db);
  sampleBattery();

  tft.init();
  tft.setRotation(0);
  drawState(isConfigured() ? ST_IDLE : ST_SETUP);

  audioInit();

  int err = 0;
  g_enc = opus_encoder_create(AUDIO_RATE, 1, OPUS_APPLICATION_VOIP, &err);
  if (err != OPUS_OK) {
    Serial.printf("[opus] 编码器失败 %d\n", err);
    g_enc = nullptr;
  } else {
    opus_encoder_ctl(g_enc, OPUS_SET_BITRATE(16000));
  }

  // 与 ES8311 同跑 16 kHz，无需时钟切换或软件重采样。
  g_dec = opus_decoder_create(AUDIO_RATE, 1, &err);
  if (err != OPUS_OK) {
    Serial.printf("[opus] 解码器失败 %d\n", err);
    g_dec = nullptr;
  }

  if (isConfigured()) {
    ensureWifi();
    if (!wsConnect()) drawState(ST_ERROR);
  } else {
    Serial.println("[setup] 串口输入以下命令完成首次配网（写入 NVS，重启不丢）：");
    Serial.println("  wifi <ssid> <password>");
    Serial.println("  token <device_token>");
  }
}

void loop() {
  pollSerial();

  // 延迟关功放（播放尾音播完后自动关断 NS4150B，省电且无底噪）
  if (g_paOffAt > 0 && (long)(millis() - g_paOffAt) >= 0) {
    g_paOffAt = 0;
    setPaEnabled(false);
  }

  // 侧键防抖（30 ms）：按下开始说话，松开发送 listen/stop。
  static bool stablePressed = false;
  static bool lastRaw = false;
  static unsigned long rawChangedAt = 0;
  bool raw = (digitalRead(BTN_TALK) == LOW);
  if (raw != lastRaw) {
    lastRaw = raw;
    rawChangedAt = millis();
  }
  if (millis() - rawChangedAt >= 30 && raw != stablePressed) {
    stablePressed = raw;
    if (stablePressed) startTalking();
    else stopTalking();
  }

  // 上行：按住期间每 60 ms 发一帧 16 kHz Opus。
  static unsigned long lastFrame = 0;
  if (g_talking && g_enc && millis() - lastFrame >= FRAME_MS) {
    lastFrame = millis();
    if (micReadFrame()) {
      int n = opus_encode(g_enc, g_pcmIn, FRAME_SAMPLES, g_opusOut, sizeof(g_opusOut));
      if (n > 0) g_ws.sendBinary(g_opusOut, (size_t)n);
    }
  }

  // 下行：非阻塞轮询。
  static uint8_t rx[1024];
  bool isBinary = false;
  if (g_ws.connected()) {
    int n = g_ws.poll(rx, sizeof(rx), isBinary);
    if (n < 0) {
      if (g_state != ST_ERROR) drawState(ST_ERROR);
    } else if (n > 0 && g_dec) {
      handleMessage(rx, (size_t)n, isBinary);
    }
  }

  // 定期刷新电量（每 15 秒一次，空闲时重绘右上角电量图标）
  static unsigned long lastBattAt = 0;
  if (!g_talking && millis() - lastBattAt >= 15000) {
    lastBattAt = millis();
    int oldPct = g_battPct;
    bool oldChg = g_charging;
    sampleBattery();
    if (g_battPct != oldPct || g_charging != oldChg) {
      drawState(g_state);
    }
  }

  // 错误态 8 秒后收回；思考态超过 20 秒无回复也收回，避免卡屏。
  static unsigned long stateEnteredAt = 0;
  static State lastTracked = ST_IDLE;
  if (g_state != lastTracked) {
    lastTracked = g_state;
    stateEnteredAt = millis();
  }
  if (g_state == ST_ERROR && millis() - stateEnteredAt > 8000) {
    drawState(isConfigured() ? ST_IDLE : ST_SETUP);
  } else if (g_state == ST_THINK && millis() - stateEnteredAt > 20000) {
    drawState(ST_IDLE);
  }

  digitalWrite(LED_STATUS, g_talking ? HIGH : LOW);
  delay(2);
}
