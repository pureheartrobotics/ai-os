/**
 * Charm M1 · 固件
 *
 * 按住侧键说话 → 上行 Opus 16 kHz → 云端回答 → 下行 Opus 24 kHz 出声，
 * 屏幕显示三种状态。
 *
 * 协议顺序不能改（见 docs/m1-bom.md 第 4 节）：hello → listen/start →
 * 按 60 ms 节奏发帧 → listen/stop。一秒钟的音频在 50 ms 内推完，服务端的
 * VAD 会误判静音边界；listen/stop 早于最后一帧则会切掉句尾。
 */
#include <WiFi.h>
#include <driver/i2s.h>
#include <opus.h>

#include "config.h"
#include "server_cert.h"
#include "ws.h"

// ---------- 屏幕 ----------
// 只画三种状态（等待/在听/在说），不做角色动画：M1 的目的是验证交互，
// 屏太小放不下原画，硬塞会把「能跑」拖成「在调美工」。
#include <TFT_eSPI.h>
static TFT_eSPI tft;

static const char* STATE_TEXT[] = {"待命", "在听", "在说", "出错"};
enum State { ST_IDLE = 0, ST_LISTEN = 1, ST_SPEAK = 2, ST_ERROR = 3 };
static State g_state = ST_IDLE;

static void drawState(State s) {
  g_state = s;
  uint16_t bg = (s == ST_ERROR) ? TFT_RED : TFT_NAVY;
  tft.fillScreen(bg);
  tft.setTextColor(TFT_WHITE, bg);
  tft.setTextDatum(MC_DATUM);
  tft.drawString(STATE_TEXT[s], LCD_W / 2, LCD_H / 2, 4);
}

// ---------- 音频 ----------
static OpusEncoder* g_enc = nullptr;
static OpusDecoder* g_dec = nullptr;
static int16_t g_pcmIn[UPLINK_SAMPLES];
static int16_t g_pcmOut[DOWNLINK_SAMPLES];
static uint8_t g_opusOut[512];

static bool micInit() {
  i2s_config_t cfg = {};
  cfg.mode = (i2s_mode_t)(I2S_MODE_MASTER | I2S_MODE_RX);
  cfg.sample_rate = UPLINK_RATE;
  cfg.bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT;
  cfg.channel_format = I2S_CHANNEL_FMT_ONLY_LEFT;
  cfg.communication_format = I2S_COMM_FORMAT_STAND_I2S;
  cfg.intr_alloc_flags = ESP_INTR_FLAG_LEVEL1;
  cfg.dma_buf_count = 4;
  cfg.dma_buf_len = 256;
  cfg.use_apll = false;
  if (i2s_driver_install(I2S_MIC_PORT, &cfg, 0, nullptr) != ESP_OK) return false;

  i2s_pin_config_t pins = {};
  pins.bck_io_num = MIC_SCK;
  pins.ws_io_num = MIC_WS;
  pins.data_out_num = I2S_PIN_NO_CHANGE;
  pins.data_in_num = MIC_SD;
  return i2s_set_pin(I2S_MIC_PORT, &pins) == ESP_OK;
}

static bool spkInit() {
  i2s_config_t cfg = {};
  cfg.mode = (i2s_mode_t)(I2S_MODE_MASTER | I2S_MODE_TX);
  cfg.sample_rate = DOWNLINK_RATE;
  cfg.bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT;
  cfg.channel_format = I2S_CHANNEL_FMT_ONLY_LEFT;
  cfg.communication_format = I2S_COMM_FORMAT_STAND_I2S;
  cfg.intr_alloc_flags = ESP_INTR_FLAG_LEVEL1;
  cfg.dma_buf_count = 4;
  cfg.dma_buf_len = 256;
  if (i2s_driver_install(I2S_SPK_PORT, &cfg, 0, nullptr) != ESP_OK) return false;

  i2s_pin_config_t pins = {};
  pins.bck_io_num = SPK_BCLK;
  pins.ws_io_num = SPK_LRC;
  pins.data_out_num = SPK_DIN;
  pins.data_in_num = I2S_PIN_NO_CHANGE;
  return i2s_set_pin(I2S_SPK_PORT, &pins) == ESP_OK;
}

/** 读满一帧 16 kHz PCM。INMP441 是 24 bit 左对齐，高 16 位即所需。 */
static bool micReadFrame() {
  size_t got = 0;
  size_t want = sizeof(g_pcmIn);
  uint8_t* p = (uint8_t*)g_pcmIn;
  unsigned long deadline = millis() + 500;
  while (got < want && millis() < deadline) {
    size_t n = 0;
    if (i2s_read(I2S_MIC_PORT, p + got, want - got, &n, pdMS_TO_TICKS(100)) == ESP_OK) {
      got += n;
    } else {
      return false;
    }
  }
  return got == want;
}

static void spkWrite(const int16_t* pcm, size_t samples) {
  size_t off = 0;
  size_t want = samples * sizeof(int16_t);
  const uint8_t* p = (const uint8_t*)pcm;
  unsigned long deadline = millis() + 1000;
  while (off < want && millis() < deadline) {
    size_t n = 0;
    if (i2s_write(I2S_SPK_PORT, p + off, want - off, &n, pdMS_TO_TICKS(200)) != ESP_OK) return;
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
  Serial.printf("[net] 连接 %s:%d\n", CHARM_HOST, CHARM_PORT);
  if (!g_ws.connect(CHARM_HOST, CHARM_PORT, CHARM_PATH, CHARM_SERVER_CERT,
                    DEVICE_TOKEN, DEVICE_ID)) {
    Serial.printf("[net] 失败: %s\n", g_ws.lastError());
    return false;
  }
  sendHello();
  Serial.println("[net] 已连接");
  return true;
}

static void ensureWifi() {
  if (WiFi.status() == WL_CONNECTED) return;
  Serial.printf("[wifi] 连接 %s\n", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  unsigned long deadline = millis() + 20000;
  while (WiFi.status() != WL_CONNECTED && millis() < deadline) delay(200);
  Serial.printf("[wifi] %s\n", WiFi.status() == WL_CONNECTED ? "已连接" : "失败");
}

// ---------- 下行处理 ----------
/**
 * 处理网关消息。
 *
 * 只关心两件事：tts 的 start/stop 切屏幕状态，二进制帧解码播放。
 * 字幕文本直接丢弃 —— 这块屏太小，念出来就够了。
 */
static void handleMessage(const uint8_t* data, size_t len, bool isBinary) {
  if (isBinary) {
    int n = opus_decode(g_dec, data, len, g_pcmOut, DOWNLINK_SAMPLES, 0);
    if (n > 0) {
      if (g_state != ST_SPEAK) drawState(ST_SPEAK);
      spkWrite(g_pcmOut, n);
    }
    return;
  }

  // 文本是 JSON；用最省的字符串匹配，避免为一个字段引入 JSON 库。
  char tmp[256];
  size_t take = len < sizeof(tmp) - 1 ? len : sizeof(tmp) - 1;
  memcpy(tmp, data, take);
  tmp[take] = 0;

  if (strstr(tmp, "\"type\":\"tts\"") && strstr(tmp, "\"state\":\"start\"")) {
    drawState(ST_SPEAK);
  } else if (strstr(tmp, "\"type\":\"tts\"") && strstr(tmp, "\"state\":\"stop\"")) {
    drawState(ST_IDLE);
  }
}

// ---------- 一轮对话 ----------
static bool talking = false;

static void startTalking() {
  if (talking) return;
  ensureWifi();
  if (!g_ws.connected() && !wsConnect()) {
    drawState(ST_ERROR);
    return;
  }
  talking = true;
  drawState(ST_LISTEN);
  sendListen("start");
  Serial.println("[talk] 开始");
}

static void stopTalking() {
  if (!talking) return;
  talking = false;
  sendListen("stop");
  drawState(ST_IDLE);
  Serial.println("[talk] 结束");
}

void setup() {
  Serial.begin(115200);
  delay(300);

  tft.init();
  tft.setRotation(0);
  tft.fillScreen(TFT_NAVY);
  drawState(ST_IDLE);

  pinMode(BTN_TALK, INPUT_PULLUP);
  pinMode(LED_STATUS, OUTPUT);

  if (!micInit()) Serial.println("[audio] 麦克风初始化失败");
  if (!spkInit()) Serial.println("[audio] 功放初始化失败");

  int err = 0;
  g_enc = opus_encoder_create(UPLINK_RATE, 1, OPUS_APPLICATION_VOIP, &err);
  if (err != OPUS_OK) { Serial.printf("[opus] 编码器失败 %d\n", err); g_enc = nullptr; }
  else opus_encoder_ctl(g_enc, OPUS_SET_BITRATE(16000));

  g_dec = opus_decoder_create(DOWNLINK_RATE, 1, &err);
  if (err != OPUS_OK) { Serial.printf("[opus] 解码器失败 %d\n", err); g_dec = nullptr; }

  ensureWifi();
  wsConnect();
}

void loop() {
  // 按键：按下开始，松开结束。非阻塞，其它事情照常跑。
  bool pressed = (digitalRead(BTN_TALK) == LOW);
  static bool was = false;
  if (pressed && !was) startTalking();
  if (!pressed && was) stopTalking();
  was = pressed;

  // 上行：按住期间每 60 ms 发一帧。
  static unsigned long lastFrame = 0;
  if (talking && g_enc && millis() - lastFrame >= FRAME_MS) {
    lastFrame = millis();
    if (micReadFrame()) {
      int n = opus_encode(g_enc, g_pcmIn, UPLINK_SAMPLES, g_opusOut, sizeof(g_opusOut));
      if (n > 0) g_ws.sendBinary(g_opusOut, (size_t)n);
    }
  }

  // 下行：一次取一帧就返回，不阻塞按键与采集。
  static uint8_t rx[1024];
  bool isBinary = false;
  int n = g_ws.poll(rx, sizeof(rx), isBinary);
  if (n < 0) {
    // 断线：下一轮 startTalking 会重连。
    if (g_state != ST_ERROR) drawState(ST_ERROR);
  } else if (n > 0 && g_dec) {
    handleMessage(rx, (size_t)n, isBinary);
  }

  // 空闲时把上次说话留下的错误状态收回，避免一直红屏。
  static unsigned long errAt = 0;
  if (g_state == ST_ERROR) {
    if (errAt == 0) errAt = millis();
    else if (millis() - errAt > 8000) { errAt = 0; drawState(ST_IDLE); }
  } else {
    errAt = 0;
  }

  digitalWrite(LED_STATUS, talking ? HIGH : LOW);
  delay(2);
}
