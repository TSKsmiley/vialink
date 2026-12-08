// SPDX-License-Identifier: GPL-2.0-or-later
// The parts of the postcard wire format (https://postcard.jamesmunns.com/wire-format)
// that RMK's Rynk messages use. Rynk payloads are serde types from rmk-types,
// written with postcard:
// - u8 and bool are one byte; u16, u32 and u64 are LEB128 varints;
// - f32 is 4 bytes little-endian;
// - a sequence, string or map is a varint length, then its items;
// - an enum is its variant's declaration index as a varint, then its fields;
// - an Option is 0x00 (None) or 0x01 then the value;
// - a struct or tuple is its fields in declaration order, with nothing between.

export class PostcardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PostcardError";
  }
}

export class Writer {
  private readonly out: number[] = [];

  u8(value: number): this {
    if (!Number.isInteger(value) || value < 0 || value > 0xff)
      throw new PostcardError(`${value} is not a u8`);
    this.out.push(value);
    return this;
  }

  bool(value: boolean): this {
    return this.u8(value ? 1 : 0);
  }

  /** An unsigned varint: u16, u32, a length or an enum variant index. */
  varint(value: number, max = 0xffffffff): this {
    if (!Number.isInteger(value) || value < 0 || value > max) {
      throw new PostcardError(`${value} does not fit in ${max.toString(16).length * 4} bits`);
    }
    let v = value;
    while (v >= 0x80) {
      this.out.push((v % 0x80) | 0x80);
      v = Math.floor(v / 0x80);
    }
    this.out.push(v);
    return this;
  }

  u16(value: number): this {
    return this.varint(value, 0xffff);
  }

  u32(value: number): this {
    return this.varint(value);
  }

  u64(value: bigint): this {
    if (value < 0n || value > 0xffffffffffffffffn) throw new PostcardError(`${value} is not a u64`);
    let v = value;
    while (v >= 0x80n) {
      this.out.push(Number(v & 0x7fn) | 0x80);
      v >>= 7n;
    }
    this.out.push(Number(v));
    return this;
  }

  f32(value: number): this {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setFloat32(0, value, true);
    this.out.push(...b);
    return this;
  }

  /** A byte sequence (Vec<u8>): its length, then the bytes. */
  bytes(data: Uint8Array | readonly number[]): this {
    this.varint(data.length);
    for (const b of data) this.u8(b);
    return this;
  }

  string(value: string): this {
    return this.bytes(new TextEncoder().encode(value));
  }

  seq<T>(items: readonly T[], write: (w: this, item: T) => void): this {
    this.varint(items.length);
    for (const item of items) write(this, item);
    return this;
  }

  option<T>(value: T | null, write: (w: this, value: T) => void): this {
    if (value === null) return this.u8(0);
    this.u8(1);
    write(this, value);
    return this;
  }

  finish(): Uint8Array {
    return Uint8Array.from(this.out);
  }
}

export class Reader {
  private pos = 0;
  private readonly data: Uint8Array;

  constructor(data: Uint8Array) {
    this.data = data;
  }

  get remaining(): number {
    return this.data.length - this.pos;
  }

  u8(): number {
    if (this.pos >= this.data.length) throw new PostcardError("the message ended early");
    return this.data[this.pos++];
  }

  bool(): boolean {
    const b = this.u8();
    if (b > 1) throw new PostcardError(`${b} is not a bool`);
    return b === 1;
  }

  varint(max = 0xffffffff): number {
    let value = 0;
    let scale = 1;
    for (let i = 0; i < 5; i++) {
      const b = this.u8();
      value += (b & 0x7f) * scale;
      if (!(b & 0x80)) {
        if (value > max) throw new PostcardError(`${value} is out of range`);
        return value;
      }
      scale *= 0x80;
    }
    throw new PostcardError("a varint is too long");
  }

  u16(): number {
    return this.varint(0xffff);
  }

  u32(): number {
    return this.varint();
  }

  u64(): bigint {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const b = this.u8();
      value |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) return value;
    }
    throw new PostcardError("a varint is too long");
  }

  f32(): number {
    if (this.remaining < 4) throw new PostcardError("the message ended early");
    const v = new DataView(this.data.buffer, this.data.byteOffset + this.pos, 4).getFloat32(0, true);
    this.pos += 4;
    return v;
  }

  bytes(): Uint8Array {
    const n = this.varint();
    if (n > this.remaining) throw new PostcardError("the message ended early");
    const out = this.data.slice(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  string(): string {
    return new TextDecoder("utf-8", { fatal: true }).decode(this.bytes());
  }

  seq<T>(read: (r: this) => T): T[] {
    const n = this.varint();
    const out: T[] = [];
    for (let i = 0; i < n; i++) out.push(read(this));
    return out;
  }

  option<T>(read: (r: this) => T): T | null {
    const tag = this.u8();
    if (tag === 0) return null;
    if (tag === 1) return read(this);
    throw new PostcardError(`${tag} is not an Option tag`);
  }

  /** Throws unless every byte was read (Rynk rejects trailing bytes too). */
  end(): void {
    if (this.remaining !== 0) throw new PostcardError(`${this.remaining} unexpected bytes at the end`);
  }
}

/** Encodes a value with a writer function. */
export function encode<T>(write: (w: Writer, value: T) => void, value: T): Uint8Array {
  const w = new Writer();
  write(w, value);
  return w.finish();
}

/** Decodes a whole buffer with a reader function. */
export function decode<T>(read: (r: Reader) => T, data: Uint8Array): T {
  const r = new Reader(data);
  const value = read(r);
  r.end();
  return value;
}
