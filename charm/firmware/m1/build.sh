#!/usr/bin/env bash
# 编译 M1 固件。
#
# 用法：./build.sh            编译
#       ./build.sh --upload   编译并烧录（需要板子插上）
#
# TFT_eSPI 的引脚用编译标志传入，不改库文件：改库会让编译结果依赖那台机器的
# ~/Arduino/libraries 状态，换台机器就复现不了。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

ARDUINO_CLI="${ARDUINO_CLI:-$(command -v arduino-cli || echo /tmp/acli/arduino-cli)}"
if [[ ! -x "$ARDUINO_CLI" ]]; then
  echo "找不到 arduino-cli（请安装到 PATH 或设置 ARDUINO_CLI）" >&2
  exit 1
fi

FQBN="esp32:esp32:esp32s3:PartitionScheme=huge_app,CDCOnBoot=cdc,PSRAM=opi,FlashSize=16M"

FLAGS=(
  -DUSER_SETUP_LOADED=1
  -DST7789_DRIVER=1
  -DTFT_WIDTH=240
  -DTFT_HEIGHT=240
  -DTFT_MISO=-1
  -DTFT_MOSI=11
  -DTFT_SCLK=12
  -DTFT_CS=-1
  -DTFT_DC=9
  -DTFT_RST=14
  -DTFT_BL=13
  -DTFT_BACKLIGHT_ON=LOW
  -DTFT_SPI_MODE=SPI_MODE3
  -DLOAD_GLCD=1
  -DLOAD_FONT2=1
  -DLOAD_FONT4=1
  -DSPI_FREQUENCY=40000000
)

ARGS=()
for f in "${FLAGS[@]}"; do
  ARGS+=(--build-property "compiler.cpp.extra_flags=$f")
done

if [[ "${1:-}" == "--upload" ]]; then
  PORT="${2:-}"
  if [[ -z "$PORT" ]]; then
    echo "用法：./build.sh --upload /dev/ttyACM0" >&2
    exit 1
  fi
  "$ARDUINO_CLI" compile --fqbn "$FQBN" "${ARGS[@]}" --upload -p "$PORT" .
else
  "$ARDUINO_CLI" compile --fqbn "$FQBN" "${ARGS[@]}" .
fi
