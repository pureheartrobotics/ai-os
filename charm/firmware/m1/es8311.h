/**
 * ES8311 极简 I2C 驱动（零外部依赖，仅用 Wire）。
 *
 * 针对 M1 口袋机固定工作点：
 *   - I2S 从模式（ESP32-S3 提供 MCLK / BCLK / LRCK）
 *   - 16 kHz 采样率，16-bit 标准飞利浦 I2S 格式，MCLK = 256 × Fs = 4.096 MHz
 *   - 模拟麦克风（MIC1P/MIC1N 差分输入，内建 MICBIAS + PGA）
 *   - 单端/差分模拟输出驱动 NS4150B D 类功放
 *
 * 寄存器序列对照 Everest ES8311 Datasheet 与 ESP-ADF 官方驱动，
 * 避免引入会随版本变动或锁死 IDF 版本的第三方组件。
 */
#pragma once

#include <Arduino.h>
#include <Wire.h>

class Es8311 {
 public:
  bool begin(int sdaPin, int sclPin, uint8_t addr = 0x18) {
    _addr = addr;
    Wire.begin(sdaPin, sclPin);
    Wire.setClock(400000);

    // 确认芯片在总线上响应（读芯片 ID 高字节，ES8311 固定 0x83）。
    uint8_t id1 = 0;
    if (!readReg(0xFD, id1)) return false;

    // 1. 软复位并开启时钟状态机（CSM）
    if (!writeReg(0x00, 0x1F)) return false;
    delay(20);
    if (!writeReg(0x00, 0x00)) return false;
    if (!writeReg(0x00, 0x80)) return false;  // CSM_ON = 1, slave mode

    // 2. 时钟树：MCLK = 4.096 MHz, Fs = 16 kHz (MCLK/Fs = 256)
    //    REG01: 打开 MCLK、BCLK、ADC/DAC 时钟，MCLK 来自 MCLK 引脚
    if (!writeReg(0x01, 0x3F)) return false;
    //    REG02: pre_div=1 (0x00), pre_multi=1 (0x00), dig_mclk=MCLK
    if (!writeReg(0x02, 0x00)) return false;
    //    REG03: fs_mode=0 (single speed), adc_osr=0x10 (64x)
    if (!writeReg(0x03, 0x10)) return false;
    //    REG04: dac_osr=0x10 (64x)
    if (!writeReg(0x04, 0x10)) return false;
    //    REG05: adc_div=1, dac_div=1
    if (!writeReg(0x05, 0x00)) return false;
    //    REG06: bclk_div=4 (slave 模式下作为内部分频)
    if (!writeReg(0x06, 0x03)) return false;
    //    REG07/08: LRCK 分频 = 256 - 1 = 0x00FF
    if (!writeReg(0x07, 0x00)) return false;
    if (!writeReg(0x08, 0xFF)) return false;

    // 3. I2S 串口格式：16-bit 标准 I2S（SDPIN = DAC, SDPOUT = ADC）
    if (!writeReg(0x09, 0x0C)) return false;  // DAC: 16-bit I2S
    if (!writeReg(0x0A, 0x0C)) return false;  // ADC: 16-bit I2S

    // 4. 上电模拟模块（系统参考、VMID、DAC、ADC、模拟麦偏置）
    if (!writeReg(0x0B, 0x00)) return false;
    if (!writeReg(0x0C, 0x00)) return false;
    if (!writeReg(0x0D, 0x01)) return false;  // 上电模拟与 VMID
    if (!writeReg(0x0E, 0x02)) return false;  // 开启模拟 PGA 与 ADC
    if (!writeReg(0x10, 0x1F)) return false;  // 保持正常低功耗偏置
    if (!writeReg(0x11, 0x7F)) return false;
    if (!writeReg(0x12, 0x00)) return false;  // 开启 DAC
    if (!writeReg(0x13, 0x10)) return false;  // 开启输出驱动（驱动 NS4150B）

    // 5. 模拟麦输入通道与 PGA 增益
    //    REG14: bit[5:4]=01 选择模拟麦 MIC1P/MIC1N，bit[3:0]=0x0A 约 +30 dB PGA
    if (!writeReg(0x14, 0x1A)) return false;
    if (!writeReg(0x15, 0x40)) return false;  // ADC 淡入淡出
    if (!writeReg(0x16, 0x24)) return false;  // 麦增益微调（约 +24 dB scale）
    if (!writeReg(0x17, 0xBF)) return false;  // ADC 数字音量（0 dB）
    if (!writeReg(0x1B, 0x0A)) return false;  // ADC 高通滤波，滤掉直流偏置与风噪
    if (!writeReg(0x1C, 0x6A)) return false;  // 开启 ADC EQ/HPF

    // 6. DAC 静音解除与默认音量
    if (!writeReg(0x31, 0x00)) return false;  // 取消 DAC 软静音
    if (!writeReg(0x37, 0x08)) return false;  // DAC 淡入淡出防爆音
    if (!setSpeakerVolume(75)) return false;

    _ready = true;
    return true;
  }

  bool ready() const { return _ready; }

  /** 设置扬声器音量（0–100）。ES8311 REG32 范围 0x00(-95.5dB) ~ 0xBF(0dB) ~ 0xFF(+32dB)。 */
  bool setSpeakerVolume(int percent) {
    if (percent < 0) percent = 0;
    if (percent > 100) percent = 100;
    _vol = percent;
    // 映射到 0x00 ~ 0xBF（不超过 0 dB，避免削波失真驱动 NS4150B）
    uint8_t reg = (percent == 0) ? 0x00 : (uint8_t)(0x40 + (percent * (0xBF - 0x40)) / 100);
    return writeReg(0x32, reg);
  }

  int speakerVolume() const { return _vol; }

  bool setMute(bool muted) {
    return writeReg(0x31, muted ? 0x60 : 0x00);
  }

 private:
  uint8_t _addr = 0x18;
  bool _ready = false;
  int _vol = 75;

  bool writeReg(uint8_t reg, uint8_t val) {
    Wire.beginTransmission(_addr);
    Wire.write(reg);
    Wire.write(val);
    return Wire.endTransmission() == 0;
  }

  bool readReg(uint8_t reg, uint8_t& val) {
    Wire.beginTransmission(_addr);
    Wire.write(reg);
    if (Wire.endTransmission(false) != 0) return false;
    if (Wire.requestFrom(_addr, (uint8_t)1) != 1) return false;
    val = Wire.read();
    return true;
  }
};
