// SPDX-License-Identifier: GPL-2.0-or-later
// Rynk framing, after rmk-types 0.4.0 src/protocol/rynk/ (message.rs,
// deframer.rs): a frame is CMD (u16 little-endian), SEQ (u8) and a postcard
// payload, COBS-encoded and ended by one 0x00. The byte stream is
// self-synchronising: the receiver splits on 0x00 and decodes each piece.
// Over BLE HID a frame is cut into 32-byte reports and the last one is
// zero-padded; the padding decodes as empty frames, which are skipped, as is
// anything shorter than the 3-byte header.

export const RYNK_HEADER_SIZE = 3;

export class FrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FrameError";
  }
}

/** COBS-encodes `data` and appends the 0x00 delimiter. */
export function cobsEncode(data: Uint8Array): Uint8Array {
  const out: number[] = [0];
  let codeAt = 0;
  let code = 1;
  for (const b of data) {
    if (b === 0) {
      out[codeAt] = code;
      codeAt = out.length;
      out.push(0);
      code = 1;
    } else {
      out.push(b);
      code++;
      if (code === 0xff) {
        out[codeAt] = code;
        codeAt = out.length;
        out.push(0);
        code = 1;
      }
    }
  }
  out[codeAt] = code;
  out.push(0);
  return Uint8Array.from(out);
}

/** Decodes one COBS block (without its 0x00 delimiter). */
export function cobsDecode(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  let i = 0;
  while (i < data.length) {
    const code = data[i];
    if (code === 0) throw new FrameError("a zero byte inside a COBS block");
    if (i + code > data.length) throw new FrameError("a COBS block ends early");
    for (let j = 1; j < code; j++) out.push(data[i + j]);
    i += code;
    if (code !== 0xff && i < data.length) out.push(0);
  }
  return Uint8Array.from(out);
}

export interface Frame {
  cmd: number;
  seq: number;
  payload: Uint8Array;
}

/** A frame on the wire: header and payload, COBS-encoded, with its delimiter. */
export function encodeFrame(cmd: number, seq: number, payload: Uint8Array): Uint8Array {
  const raw = new Uint8Array(RYNK_HEADER_SIZE + payload.length);
  raw[0] = cmd & 0xff;
  raw[1] = (cmd >> 8) & 0xff;
  raw[2] = seq & 0xff;
  raw.set(payload, RYNK_HEADER_SIZE);
  return cobsEncode(raw);
}

/**
 * Collects bytes as they arrive (in reports of any size) and returns each
 * complete frame. A block that fails to decode is dropped, as rmk-types'
 * Deframer does, so one bad frame doesn't stop the stream.
 */
export class Deframer {
  private buffer: number[] = [];
  /** Called with each block that could not be decoded. */
  onError: ((err: Error) => void) | null = null;

  push(chunk: Uint8Array): Frame[] {
    const frames: Frame[] = [];
    for (const b of chunk) {
      if (b !== 0) {
        this.buffer.push(b);
        continue;
      }
      if (this.buffer.length === 0) continue; // padding
      const block = Uint8Array.from(this.buffer);
      this.buffer = [];
      try {
        const raw = cobsDecode(block);
        if (raw.length < RYNK_HEADER_SIZE) continue;
        frames.push({
          cmd: raw[0] | (raw[1] << 8),
          seq: raw[2],
          payload: raw.slice(RYNK_HEADER_SIZE),
        });
      } catch (err) {
        this.onError?.(err as Error);
      }
    }
    return frames;
  }

  reset(): void {
    this.buffer = [];
  }
}
