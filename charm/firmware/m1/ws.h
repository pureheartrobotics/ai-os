/**
 * 最小 WebSocket 客户端，跑在 WiFiClientSecure 上。
 *
 * 为什么不用现成库：ArduinoWebsockets 的 connectSecure() 内部自己 new 一个
 * TLS 客户端，没有地方传入自定义 CA —— 而我们必须钉住自己那张自签证书
 * （原因见 config.h）。自己实现握手与帧收发只有两百行，换来确定性。
 *
 * 缓冲很重要：帧头可能分几次到达。上一版直接读 socket 再判断「够不够」，
 * 读走半个帧头就 return，字节就永久丢了，之后整条流错位、音频静默失败。
 * 所以所有读都先进 _buf，凑齐一帧才消费。
 *
 * 只实现用到的部分：客户端掩码、文本/二进制、ping/pong、关闭。
 * 不支持分片与扩展协商 —— 网关也不发这些。
 */
#pragma once

#include <WiFiClientSecure.h>
#include <Arduino.h>

class WsClient {
 public:
  bool connect(const char* host, uint16_t port, const char* path, const char* ca,
               const char* bearer, const char* deviceId) {
    _tls.stop();
    _len = 0;
    _tls.setCACert(ca);
    _tls.setTimeout(15000);
    if (!_tls.connect(host, port)) {
      _err = "tls";
      return false;
    }

    _tls.print(String("GET ") + path + " HTTP/1.1\r\n" +
               "Host: " + host + "\r\n" +
               "Upgrade: websocket\r\n" +
               "Connection: Upgrade\r\n" +
               "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
               "Sec-WebSocket-Version: 13\r\n" +
               "Authorization: Bearer " + bearer + "\r\n" +
               "Device-Id: " + deviceId + "\r\n"
               "\r\n");

    // 读状态行与头部，直到空行。只关心 101。
    unsigned long deadline = millis() + 10000;
    String line = _readLineBlocking(deadline);
    if (!line.startsWith("HTTP/1.1 101") && !line.startsWith("HTTP/1.0 101")) {
      _err = "handshake";
      _tls.stop();
      return false;
    }
    while (millis() < deadline) {
      line = _readLineBlocking(deadline);
      if (line.length() == 0) return true;
    }
    _err = "handshake-timeout";
    _tls.stop();
    return false;
  }

  bool connected() { return _tls.connected(); }
  bool sendText(const char* data, size_t len) { return _send(0x1, (const uint8_t*)data, len); }
  bool sendBinary(const uint8_t* data, size_t len) { return _send(0x2, data, len); }

  /**
   * 非阻塞取一帧。
   *
   * @return 负载长度；0 表示还没凑齐一帧；负数表示连接断开。
   */
  int poll(uint8_t* out, size_t cap, bool& isBinary) {
    if (!_tls.connected()) return -1;
    _fill();

    if (_len < 2) return 0;

    uint8_t h0 = _buf[0];
    uint8_t h1 = _buf[1];
    uint8_t opcode = h0 & 0x0F;
    bool masked = h1 & 0x80;
    uint64_t plen = h1 & 0x7F;
    size_t hdr = 2;

    if (plen == 126) {
      if (_len < 4) return 0;
      plen = ((uint64_t)_buf[2] << 8) | _buf[3];
      hdr = 4;
    } else if (plen == 127) {
      if (_len < 10) return 0;
      plen = 0;
      for (int i = 0; i < 8; i++) plen = (plen << 8) | _buf[2 + i];
      hdr = 10;
    }

    uint8_t mask[4] = {0, 0, 0, 0};
    if (masked) {
      if (_len < hdr + 4) return 0;
      for (int i = 0; i < 4; i++) mask[i] = _buf[hdr + i];
      hdr += 4;
    }

    size_t total = hdr + (size_t)plen;
    if (_len < total) return 0;   // 整帧未到，等下次；一个字节都不消费

    if (plen > cap) {
      _consume(total);
      return 0;
    }

    for (size_t i = 0; i < plen; i++) {
      uint8_t b = _buf[hdr + i];
      out[i] = masked ? (b ^ mask[i % 4]) : b;
    }
    _consume(total);

    if (opcode == 0x8) { _tls.stop(); return -1; }
    if (opcode == 0x9) { _send(0xA, out, plen); return 0; }  // ping -> pong
    if (opcode == 0xA) return 0;                             // pong

    isBinary = (opcode == 0x2);
    return (int)plen;
  }

  void close() { _tls.stop(); }
  const char* lastError() { return _err; }

 private:
  WiFiClientSecure _tls;
  const char* _err = "";
  // 8 KB 足够容纳一个音频帧（60 ms Opus 通常 < 200 字节）加上若干 JSON 消息。
  uint8_t _buf[8192];
  size_t _len = 0;

  /** 把 socket 里已到的数据搬进缓冲，不阻塞。 */
  void _fill() {
    while (_tls.available() && _len < sizeof(_buf)) {
      int r = _tls.read(_buf + _len, sizeof(_buf) - _len);
      if (r <= 0) break;
      _len += (size_t)r;
    }
  }

  void _consume(size_t n) {
    if (n >= _len) { _len = 0; return; }
    memmove(_buf, _buf + n, _len - n);
    _len -= n;
  }

  String _readLineBlocking(unsigned long deadline) {
    String s;
    while (millis() < deadline) {
      if (_tls.available()) {
        char c = _tls.read();
        if (c == '\n') return s;
        if (c != '\r') s += c;
      } else {
        delay(1);
      }
    }
    return s;
  }

  bool _send(uint8_t opcode, const uint8_t* data, size_t len) {
    if (!_tls.connected()) return false;
    uint8_t head[14];
    size_t n = 0;
    head[n++] = 0x80 | opcode;  // FIN + opcode
    if (len < 126) {
      head[n++] = 0x80 | (uint8_t)len;
    } else if (len < 65536) {
      head[n++] = 0x80 | 126;
      head[n++] = (len >> 8) & 0xFF;
      head[n++] = len & 0xFF;
    } else {
      head[n++] = 0x80 | 127;
      for (int i = 7; i >= 0; i--) head[n++] = (len >> (8 * i)) & 0xFF;
    }
    // 客户端必须掩码，否则服务端会按协议断开。
    uint8_t mask[4] = {0x12, 0x34, 0x56, 0x78};
    for (int i = 0; i < 4; i++) head[n++] = mask[i];

    _tls.write(head, n);
    uint8_t chunk[256];
    size_t off = 0;
    while (off < len) {
      size_t take = (len - off < sizeof(chunk)) ? len - off : sizeof(chunk);
      for (size_t i = 0; i < take; i++) chunk[i] = data[off + i] ^ mask[(off + i) % 4];
      _tls.write(chunk, take);
      off += take;
    }
    return true;
  }
};
