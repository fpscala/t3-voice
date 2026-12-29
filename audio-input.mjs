// Commands are JSON lines; a NUL at a record boundary introduces u32be length + PCM16LE.
export function decodeInput(line, audio) {
  const header = Buffer.alloc(5);
  let filled = 0, packet, offset = 0, chars = 0, pieces = [];
  return chunk => {
    let i = 0;
    while (i < chunk.length) {
      if (packet) {
        const n = chunk.copy(packet, offset, i, i + packet.length - offset);
        i += n; offset += n;
        if (offset === packet.length) { audio(packet); packet = null; offset = 0; }
      } else if (filled || (!chars && chunk[i] === 0)) {
        header[filled++] = chunk[i++];
        if (filled < 5) continue;
        filled = 0;
        const size = header.readUInt32BE(1);
        if (!size || size > 262144 || size % 2) throw new Error('Invalid PCM packet');
        packet = Buffer.allocUnsafe(size);
      } else {
        const nl = chunk.indexOf(10, i);
        const piece = chunk.subarray(i, nl < 0 ? chunk.length : nl);
        chars += piece.length;
        if (chars > 1048576) throw new Error('Oversized voice command');
        pieces.push(piece);
        if (nl < 0) break;
        line(Buffer.concat(pieces, chars).toString());
        chars = 0; pieces = []; i = nl + 1;
      }
    }
  };
}

// Reuse a fixed frame buffer. VAD owns each emitted float frame asynchronously.
export function pcmFrames(emit) {
  const ring = Buffer.allocUnsafe(1024);
  let used = 0;
  function push(buf) {
    for (let i = 0; i < buf.length;) {
      const n = buf.copy(ring, used, i, i + ring.length - used);
      used += n; i += n;
      if (used !== ring.length) continue;
      used = 0;
      const frame = new Float32Array(512);
      for (let j = 0; j < frame.length; j++) frame[j] = ring.readInt16LE(j * 2) / 32768;
      emit(frame);
    }
  }
  push.reset = () => { used = 0; };
  return push;
}
