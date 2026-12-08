// SPDX-License-Identifier: GPL-2.0-or-later
// The physical layout a Rynk keyboard sends (GetLayout), after rmk-config
// 0.8.0 src/layout.rs (LayoutInfo::from_compressed_blob, build_layout_blob):
// a postcard LayoutInfo compressed with raw DEFLATE. An empty blob means the
// firmware has no [layout] in keyboard.toml. Positions and sizes are in key
// units (1u), angles in degrees, as in KLE.
// Unverified: these types come from rmk-config's source, not from golden
// bytes, so a mismatch shows up as a decode error on a real keyboard.

import { encode, decode, type Reader, type Writer } from "./postcard.ts";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A rotation: degrees about the point (px, py). */
export interface Region {
  deg: number;
  px: number;
  py: number;
}

export interface LayoutKey {
  row: number;
  col: number;
  rect: Rect;
  /** Rotation in degrees (about `pivot` when set). */
  r: number;
  /** A second rectangle for stepped keys such as ISO Enter. */
  rect2: Rect | null;
  pivot: Region | null;
}

export interface LayoutEncoder {
  id: number;
  x: number;
  y: number;
  pivot: Region | null;
}

export interface LayoutVariant {
  name: string;
  keys: LayoutKey[];
  encoders: LayoutEncoder[];
}

export interface LayoutInfo {
  defaultVariant: number;
  variants: LayoutVariant[];
}

const readRect = (r: Reader): Rect => ({ x: r.f32(), y: r.f32(), w: r.f32(), h: r.f32() });
const writeRect = (w: Writer, v: Rect) => w.f32(v.x).f32(v.y).f32(v.w).f32(v.h);
const readRegion = (r: Reader): Region => ({ deg: r.f32(), px: r.f32(), py: r.f32() });
const writeRegion = (w: Writer, v: Region) => w.f32(v.deg).f32(v.px).f32(v.py);

export function readLayoutInfo(r: Reader): LayoutInfo {
  return {
    defaultVariant: r.u8(),
    variants: r.seq((r) => ({
      name: r.string(),
      keys: r.seq((r) => ({
        row: r.u8(),
        col: r.u8(),
        rect: readRect(r),
        r: r.f32(),
        rect2: r.option(readRect),
        pivot: r.option(readRegion),
      })),
      encoders: r.seq((r) => ({ id: r.u8(), x: r.f32(), y: r.f32(), pivot: r.option(readRegion) })),
    })),
  };
}

export function writeLayoutInfo(w: Writer, info: LayoutInfo): void {
  w.u8(info.defaultVariant);
  w.seq(info.variants, (w, v) => {
    w.string(v.name);
    w.seq(v.keys, (w, k) => {
      w.u8(k.row).u8(k.col);
      writeRect(w, k.rect);
      w.f32(k.r);
      w.option(k.rect2, writeRect);
      w.option(k.pivot, writeRegion);
    });
    w.seq(v.encoders, (w, e) => {
      w.u8(e.id).f32(e.x).f32(e.y);
      w.option(e.pivot, writeRegion);
    });
  });
}

async function pipe(data: Uint8Array, stream: TransformStream<Uint8Array, Uint8Array>): Promise<Uint8Array> {
  const out = new Response(new Blob([data as BlobPart]).stream().pipeThrough(stream));
  return new Uint8Array(await out.arrayBuffer());
}

/** Decodes GetLayout's blob; null when the keyboard has no layout. */
export async function decodeLayoutBlob(blob: Uint8Array): Promise<LayoutInfo | null> {
  if (blob.length === 0) return null;
  const raw = await pipe(
    blob,
    new DecompressionStream("deflate-raw") as TransformStream<Uint8Array, Uint8Array>,
  );
  return decode(readLayoutInfo, raw);
}

/** Builds a blob as the firmware does (for the simulator and tests). */
export function encodeLayoutBlob(info: LayoutInfo): Promise<Uint8Array> {
  return pipe(
    encode(writeLayoutInfo, info),
    new CompressionStream("deflate-raw") as TransformStream<Uint8Array, Uint8Array>,
  );
}
