/**
 * WAV 静音裁剪。
 *
 * TTS 每段音频自己带了约 215 ms 开头静音和 212 ms 结尾静音。网页端按句子逐段播放，
 * 三句话就多出 1.3 秒的空白——听感上是「每句话之间停顿很久」，但其实是音频本身的
 * 填充，不是网络或播放器的问题。
 *
 * 在这里裁掉，网页和语音设备同时受益，也不用每个客户端各写一遍。
 *
 * 只做一件事：找到首尾超过阈值的采样，保留中间。阈值定得保守（-42 dBFS 左右），
 * 低于它的算静音；宁可少裁一点也不切掉气声。
 */

/** 认为「不是静音」的振幅阈值（PCM16）。约 -42 dBFS。 */
const SILENCE_THRESHOLD = 260;

/** 裁剪后两侧各留一点，避免句子起头太生硬。 */
const KEEP_LEAD_MS = 40;
const KEEP_TAIL_MS = 60;

/** 读 16 位 WAV 头；不是 PCM16 就返回 null，交给调用方原样返回。 */
function readWavHeader(buf) {
  if (buf.length < 44) return null;
  if (buf.toString("ascii", 0, 4) !== "RIFF") return null;
  if (buf.toString("ascii", 8, 12) !== "WAVE") return null;

  let off = 12;
  let fmt = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === "fmt " && body + 16 <= buf.length) {
      fmt = {
        audioFormat: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bitsPerSample: buf.readUInt16LE(body + 14),
      };
    }
    if (id === "data") {
      if (!fmt) return null;
      // audioFormat 1 = PCM。压缩格式（含 Opus）不动，避免破坏数据。
      if (fmt.audioFormat !== 1 || fmt.bitsPerSample !== 16) return null;
      return {
        ...fmt,
        dataOffset: body,
        dataSize: Math.min(size, buf.length - body),
        headerSize: body,
      };
    }
    // 块大小是奇数时补一个填充字节，这是 RIFF 的规定。
    off = body + size + (size % 2);
  }
  return null;
}

/**
 * 裁掉首尾静音。
 *
 * 输入不是 16 位 PCM WAV、或本来就几乎没有静音时，原样返回同一个 Buffer，
 * 不做无意义的复制。
 */
export function trimWavSilence(buf) {
  const h = readWavHeader(buf);
  if (!h) return buf;

  const bytesPerSample = 2;
  const frameBytes = bytesPerSample * h.channels;
  const frames = Math.floor(h.dataSize / frameBytes);
  if (frames <= 0) return buf;

  const view = new DataView(buf.buffer, buf.byteOffset + h.dataOffset, h.dataSize);

  // 一个声道有声音就算这一段有声音：麦克风阵列/立体声里某一侧静音是正常的。
  const frameLoud = (i) => {
    for (let c = 0; c < h.channels; c++) {
      const v = Math.abs(view.getInt16(i * frameBytes + c * 2, true));
      if (v > SILENCE_THRESHOLD) return true;
    }
    return false;
  };

  let first = -1;
  let last = -1;
  for (let i = 0; i < frames; i++) {
    if (!frameLoud(i)) continue;
    if (first < 0) first = i;
    last = i;
  }
  // 整段都低于阈值：不要裁成空文件，交给调用方决定。
  if (first < 0) return buf;

  const leadFrames = Math.floor((KEEP_LEAD_MS / 1000) * h.sampleRate);
  const tailFrames = Math.floor((KEEP_TAIL_MS / 1000) * h.sampleRate);
  const start = Math.max(0, first - leadFrames);
  const end = Math.min(frames - 1, last + tailFrames);

  const newDataBytes = (end - start + 1) * frameBytes;
  const removed = h.dataSize - newDataBytes;
  // 只裁掉一小截的话不值得重写，省一次分配。
  if (removed < h.sampleRate * frameBytes * 0.05) return buf;

  const out = Buffer.alloc(h.dataOffset + newDataBytes);
  buf.copy(out, 0, 0, h.dataOffset);
  buf.copy(out, h.dataOffset, h.dataOffset + start * frameBytes, h.dataOffset + start * frameBytes + newDataBytes);

  // RIFF 长度字段 = 文件长度 - 8；data 长度按新数据写。
  out.writeUInt32LE(out.length - 8, 4);
  out.writeUInt32LE(newDataBytes, h.dataOffset - 4);
  return out;
}
