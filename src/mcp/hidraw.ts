// SPDX-License-Identifier: GPL-2.0-or-later
// Raw-HID transport for the MCP server on Linux, without node-hid: it opens
// the keyboard's /dev/hidrawN node with `fs` and exchanges 32-byte reports,
// the way src-tauri/src/hid.rs does through hidapi (whose Linux backend is
// hidraw too). Keyboards are found in sysfs: every hidraw node whose report
// descriptor declares the VIA/Vial raw-HID collection (usage page 0xFF60,
// usage 0x61).
//
// Reports: hidraw expects the report ID first on write (0 here, so 33 bytes)
// and hands back the bare 32-byte message on read. The node is opened
// non-blocking and polled every millisecond until the reply arrives, so a
// keyboard that never answers can't tie up a thread, and closing is instant.
// Replies are matched to reports by count, as in transport/webhid.ts and
// hid.rs: a late reply to a report that timed out is dropped.

import {
  closeSync,
  constants,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { RAW_HID_USAGE, RAW_HID_USAGE_PAGE, VIAL_SERIAL_NUMBER_MAGIC } from "../core/protocol/constants.ts";
import {
  DeviceDisconnectedError,
  MSG_LEN,
  TransportTimeoutError,
  type DeviceInfo,
  type Transport,
} from "../core/transport/types.ts";

/** A hidraw node with the VIA/Vial raw-HID interface. */
export interface HidrawKeyboard {
  /** "/dev/hidrawN" */
  path: string;
  productName: string;
  manufacturer: string;
  vendorId: number;
  productId: number;
  serial: string;
  /** The serial number carries Vial's magic, as vial-gui checks before talking to a board. */
  vialSerial: boolean;
}

const SYSFS_HIDRAW = "/sys/class/hidraw";

/** Every raw-HID keyboard interface the system lists (whether or not this user may open it). */
export function listHidrawKeyboards(sysfs = SYSFS_HIDRAW): HidrawKeyboard[] {
  let nodes: string[];
  try {
    nodes = readdirSync(sysfs).filter((n) => n.startsWith("hidraw"));
  } catch {
    return []; // not Linux, or no hidraw driver
  }
  const found: HidrawKeyboard[] = [];
  for (const node of nodes.sort((a, b) => Number(a.slice(6)) - Number(b.slice(6)))) {
    const device = join(sysfs, node, "device");
    let descriptor: Uint8Array;
    let uevent: string;
    try {
      descriptor = readFileSync(join(device, "report_descriptor"));
      uevent = readFileSync(join(device, "uevent"), "utf8");
    } catch {
      continue;
    }
    if (!hasRawHidCollection(descriptor)) continue;
    const fields = parseUevent(uevent);
    const id = /^([0-9a-f]+):([0-9a-f]+):([0-9a-f]+)$/i.exec(fields.HID_ID ?? "");
    const usb = usbDeviceDir(device);
    const product = usb ? readText(join(usb, "product")) : "";
    const manufacturer = usb ? readText(join(usb, "manufacturer")) : "";
    const serial = fields.HID_UNIQ || (usb ? readText(join(usb, "serial")) : "");
    found.push({
      path: `/dev/${node}`,
      productName: product || fields.HID_NAME || "Unknown keyboard",
      manufacturer,
      vendorId: id ? parseInt(id[2], 16) : 0,
      productId: id ? parseInt(id[3], 16) : 0,
      serial,
      vialSerial: serial.includes(VIAL_SERIAL_NUMBER_MAGIC),
    });
  }
  return found;
}

/**
 * True when a top-level collection of the HID report descriptor has usage
 * page 0xFF60 and usage 0x61 (HID 1.11, 6.2.2: short items, prefix byte
 * bSize | bType << 2 | bTag << 4).
 */
export function hasRawHidCollection(desc: Uint8Array): boolean {
  let usagePage = 0;
  let usage: number | null = null;
  let depth = 0;
  for (let i = 0; i < desc.length; ) {
    const prefix = desc[i];
    if (prefix === 0xfe) {
      // Long item: size in the next byte, plus tag; skip it.
      i += 3 + (desc[i + 1] ?? 0);
      continue;
    }
    const size = [0, 1, 2, 4][prefix & 0x03];
    const type = (prefix >> 2) & 0x03;
    const tag = prefix >> 4;
    let value = 0;
    for (let b = 0; b < size; b++) value |= (desc[i + 1 + b] ?? 0) << (8 * b);
    value >>>= 0;
    i += 1 + size;
    if (type === 1 && tag === 0x0)
      usagePage = value & 0xffff; // Global: Usage Page
    else if (type === 2 && tag === 0x0) {
      // Local: Usage; a 4-byte usage carries its own page in the high half.
      if (size === 4) {
        if (depth === 0 && value >>> 16 === RAW_HID_USAGE_PAGE && (value & 0xffff) === RAW_HID_USAGE)
          return true;
        usage = value & 0xffff;
      } else usage = value;
    } else if (type === 0 && tag === 0xa) {
      // Main: Collection
      if (depth === 0 && usagePage === RAW_HID_USAGE_PAGE && usage === RAW_HID_USAGE) return true;
      depth++;
      usage = null;
    } else if (type === 0 && tag === 0xc) {
      // Main: End Collection
      depth = Math.max(0, depth - 1);
    } else if (type === 0) usage = null; // other main items end the local state
  }
  return false;
}

function parseUevent(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1).trim();
  }
  return out;
}

/** The USB device above a hidraw node's HID device (…/usbN/N-M/N-M:1.1/0003:…), or null for Bluetooth. */
function usbDeviceDir(hidDevice: string): string | null {
  try {
    const iface = dirname(realpathSync(hidDevice));
    const usb = dirname(iface);
    readFileSync(join(usb, "idVendor"));
    return usb;
  } catch {
    return null;
  }
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

/** Why a hidraw node could not be opened, with what to do about it. */
export class HidrawPermissionError extends Error {
  constructor(path: string, cause: string) {
    super(
      `Cannot open ${path} (${cause}). This user has no read/write access to the keyboard's hidraw node: ` +
        "install Vial's udev rule (https://get.vial.today/manual/linux-udev.html), then unplug and replug the keyboard.",
    );
    this.name = "HidrawPermissionError";
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class HidrawTransport implements Transport {
  private readonly device: HidrawKeyboard;
  private readonly timeoutMs: number;
  private fd: number | null = null;
  private sent = 0;
  private received = 0;
  private disconnected = false;
  private readonly disconnectListeners = new Set<() => void>();
  private readonly buffer = new Uint8Array(64);

  constructor(device: HidrawKeyboard, options: { timeoutMs?: number } = {}) {
    this.device = device;
    this.timeoutMs = options.timeoutMs ?? 500;
  }

  get info(): DeviceInfo {
    return {
      productName: this.device.productName,
      vendorId: this.device.vendorId,
      productId: this.device.productId,
    };
  }

  async open(): Promise<void> {
    if (this.fd !== null) return;
    try {
      this.fd = openSync(this.device.path, constants.O_RDWR | constants.O_NONBLOCK);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? String(err);
      if (code === "EACCES" || code === "EPERM") throw new HidrawPermissionError(this.device.path, code);
      if (code === "ENOENT" || code === "ENODEV") throw new DeviceDisconnectedError();
      throw err;
    }
    this.disconnected = false;
    this.drain();
  }

  async close(): Promise<void> {
    this.disconnected = true;
    const fd = this.fd;
    this.fd = null;
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // already gone
      }
    }
  }

  onDisconnect(cb: () => void): () => void {
    this.disconnectListeners.add(cb);
    return () => this.disconnectListeners.delete(cb);
  }

  async send(report: Uint8Array): Promise<Uint8Array> {
    if (this.disconnected) throw new DeviceDisconnectedError();
    if (this.fd === null) throw new Error("the device is not open");
    if (report.length !== MSG_LEN) throw new Error(`reports must be ${MSG_LEN} bytes, got ${report.length}`);
    // Replies can only overtake reports if something unsolicited arrived; realign.
    if (this.received > this.sent) this.received = this.sent;

    const out = new Uint8Array(MSG_LEN + 1); // report ID 0, then the message
    out.set(report, 1);
    try {
      writeSync(this.fd, out);
    } catch (err) {
      // A failed write never reached the board, so no reply will come for it.
      throw this.fail(err);
    }
    this.sent += 1;
    const seq = this.sent;

    const deadline = Date.now() + this.timeoutMs;
    for (;;) {
      const reply = this.readOne();
      if (reply) {
        this.received += 1;
        if (this.received === seq) return reply;
        continue; // a late reply to a report that already timed out: drop it
      }
      if (Date.now() >= deadline) throw new TransportTimeoutError();
      await sleep(1);
      if (this.fd === null) throw new DeviceDisconnectedError();
    }
  }

  /** One report if one is waiting, else null. */
  private readOne(): Uint8Array | null {
    if (this.fd === null) throw new DeviceDisconnectedError();
    let n: number;
    try {
      n = readSync(this.fd, this.buffer, 0, this.buffer.length, null);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EAGAIN" || code === "EWOULDBLOCK" || code === "EINTR") return null;
      throw this.fail(err);
    }
    if (n <= 0) return null;
    const reply = new Uint8Array(MSG_LEN);
    reply.set(this.buffer.subarray(0, Math.min(n, MSG_LEN)));
    return reply;
  }

  /** Drops reports left over from before this connection (another program's replies). */
  private drain(): void {
    try {
      while (this.readOne()) {
        // discard
      }
    } catch {
      // reported on the first request
    }
  }

  /** Turns an I/O error into DeviceDisconnectedError (unplugged) and tells the listeners. */
  private fail(err: unknown): Error {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENODEV" || code === "EIO" || code === "EPIPE" || code === "EBADF" || code === "ENOENT") {
      if (!this.disconnected) {
        this.disconnected = true;
        for (const cb of this.disconnectListeners) cb();
      }
      return new DeviceDisconnectedError();
    }
    return err instanceof Error ? err : new Error(String(err));
  }
}
