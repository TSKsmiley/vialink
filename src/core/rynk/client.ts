// SPDX-License-Identifier: GPL-2.0-or-later
// A Rynk client over any byte link, after rynk 0.3.0's Driver (driver.rs):
// requests carry a SEQ from 1 to 255 (0 is for topics), several may be in
// flight at once (4, as rynk with alloc), and each reply is matched to its
// request by SEQ and must echo its command. Topics (CMD 0x8000+) go to
// onTopic. Deviations: a reply of Busy is retried (up to 3 times, after the
// other requests in flight finish) instead of being returned, as the protocol
// reference asks hosts to; every request has a timeout.
//
// RynkHidLink carries the byte stream over WebHID, as rynk-wasm does: the
// keyboard's vendor HID interface (usage page 0xFF14, usage 0x61) takes and
// sends 32-byte reports with report ID 0; a frame may span reports and the
// last one is zero-padded.

import { DeviceDisconnectedError, TransportTimeoutError } from "../transport/types.ts";
import { Deframer, encodeFrame, type Frame } from "./cobs.ts";
import { isTopic, readReply, type RynkErrorCode } from "./messages.ts";
import { decode, encode, type Reader, type Writer } from "./postcard.ts";

/** A byte stream to and from the keyboard. */
export interface RynkLink {
  write(data: Uint8Array): Promise<void>;
  /** Registers a receiver for incoming bytes; returns an unsubscribe function. */
  onData(cb: (chunk: Uint8Array) => void): () => void;
  onDisconnect(cb: () => void): () => void;
  close(): Promise<void>;
}

export class RynkRejectedError extends Error {
  readonly code: RynkErrorCode;
  readonly cmd: number;

  constructor(cmd: number, code: RynkErrorCode) {
    super(`the keyboard refused command 0x${cmd.toString(16).padStart(4, "0")}: ${code}`);
    this.name = "RynkRejectedError";
    this.cmd = cmd;
    this.code = code;
  }
}

export class RynkProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RynkProtocolError";
  }
}

interface Pending {
  cmd: number;
  resolve: (payload: Uint8Array) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface RynkClientOptions {
  timeoutMs?: number;
  maxInFlight?: number;
}

const BUSY_RETRIES = 3;

export class RynkClient {
  private readonly link: RynkLink;
  private readonly timeoutMs: number;
  private readonly maxInFlight: number;
  private readonly deframer = new Deframer();
  private readonly pending = new Map<number, Pending>();
  private readonly topicListeners = new Set<(cmd: number, payload: Uint8Array) => void>();
  /** Requests waiting for a free slot, and callers waiting for others to finish. */
  private readonly slotWaiters: (() => void)[] = [];
  private inFlight = 0;
  private nextSeq = 1;
  private closed = false;
  private readonly unsubscribe: (() => void)[];
  /** Largest payload the keyboard takes; set from its capabilities. */
  maxPayloadSize = Infinity;

  constructor(link: RynkLink, options: RynkClientOptions = {}) {
    this.link = link;
    this.timeoutMs = options.timeoutMs ?? 2000;
    this.maxInFlight = options.maxInFlight ?? 4;
    this.unsubscribe = [
      link.onData((chunk) => this.receive(chunk)),
      link.onDisconnect(() => this.fail(new DeviceDisconnectedError())),
    ];
  }

  /** Registers a listener for topics (layer changes, ...); returns an unsubscribe function. */
  onTopic(cb: (cmd: number, payload: Uint8Array) => void): () => void {
    this.topicListeners.add(cb);
    return () => this.topicListeners.delete(cb);
  }

  /**
   * Sends a request and resolves with the reply's value. Rejects with
   * {@link RynkRejectedError} when the keyboard answers with an error.
   */
  async call<Req, Res>(
    cmd: number,
    write: (w: Writer, req: Req) => void,
    req: Req,
    read: (r: Reader) => Res,
  ): Promise<Res> {
    const payload = encode(write, req);
    if (payload.length > this.maxPayloadSize) {
      throw new RynkProtocolError(
        `a ${payload.length}-byte request is more than the keyboard's ${this.maxPayloadSize}`,
      );
    }
    for (let attempt = 0; ; attempt++) {
      const reply = decode(readReply(read), await this.exchange(cmd, payload));
      if (reply.ok) return reply.value;
      if (reply.error !== "Busy" || attempt >= BUSY_RETRIES) throw new RynkRejectedError(cmd, reply.error);
      // The reply didn't fit beside the others in flight: retry once they are done.
      while (this.inFlight > 0) await new Promise<void>((resolve) => this.slotWaiters.push(resolve));
    }
  }

  async close(): Promise<void> {
    this.fail(new DeviceDisconnectedError("the connection was closed"));
    for (const u of this.unsubscribe) u();
    await this.link.close();
  }

  private async exchange(cmd: number, payload: Uint8Array): Promise<Uint8Array> {
    while (this.inFlight >= this.maxInFlight) {
      await new Promise<void>((resolve) => this.slotWaiters.push(resolve));
    }
    if (this.closed) throw new DeviceDisconnectedError();
    this.inFlight++;
    const seq = this.allocateSeq();
    try {
      return await new Promise<Uint8Array>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(seq);
          reject(new TransportTimeoutError(`no reply to command 0x${cmd.toString(16)} in time`));
        }, this.timeoutMs);
        this.pending.set(seq, { cmd, resolve, reject, timer });
        this.link.write(encodeFrame(cmd, seq, payload)).catch((err: Error) => {
          clearTimeout(timer);
          this.pending.delete(seq);
          reject(err);
        });
      });
    } finally {
      this.inFlight--;
      for (const wake of this.slotWaiters.splice(0)) wake();
    }
  }

  /** The next SEQ from 1 to 255 that no request in flight holds. */
  private allocateSeq(): number {
    for (;;) {
      const seq = this.nextSeq;
      this.nextSeq = seq === 255 ? 1 : seq + 1;
      if (!this.pending.has(seq)) return seq;
    }
  }

  private receive(chunk: Uint8Array): void {
    for (const frame of this.deframer.push(chunk)) this.dispatch(frame);
  }

  private dispatch(frame: Frame): void {
    if (isTopic(frame.cmd)) {
      for (const cb of this.topicListeners) cb(frame.cmd, frame.payload);
      return;
    }
    const p = this.pending.get(frame.seq);
    if (!p) return; // a reply after its timeout
    this.pending.delete(frame.seq);
    clearTimeout(p.timer);
    if (frame.cmd !== p.cmd) {
      p.reject(
        new RynkProtocolError(`sent 0x${p.cmd.toString(16)} but the reply is 0x${frame.cmd.toString(16)}`),
      );
    } else {
      p.resolve(frame.payload);
    }
  }

  private fail(err: Error): void {
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
    for (const wake of this.slotWaiters.splice(0)) wake();
  }
}

/** The vendor HID interface a Rynk keyboard serves over BLE (and the filter to ask WebHID for). */
export const RYNK_HID_FILTER = { usagePage: 0xff14, usage: 0x61 } as const;
export const RYNK_HID_REPORT_SIZE = 32;

/** The parts of WebHID's HIDDevice the link uses. */
export interface HidDeviceLike {
  readonly opened: boolean;
  open(): Promise<void>;
  close(): Promise<void>;
  sendReport(reportId: number, data: BufferSource): Promise<void>;
  addEventListener(type: "inputreport", listener: (e: { data: DataView }) => void): void;
  removeEventListener(type: "inputreport", listener: (e: { data: DataView }) => void): void;
}

/** A Rynk byte stream over 32-byte HID reports (report ID 0). */
export class RynkHidLink implements RynkLink {
  private readonly device: HidDeviceLike;
  private readonly disconnectListeners = new Set<() => void>();
  private synced = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(device: HidDeviceLike) {
    this.device = device;
  }

  async open(): Promise<void> {
    if (!this.device.opened) await this.device.open();
  }

  write(data: Uint8Array): Promise<void> {
    // A leading 0x00 ends any half frame the keyboard holds from before, as rynk's driver does.
    const bytes = this.synced ? data : Uint8Array.from([0, ...data]);
    this.synced = true;
    const send = async () => {
      for (let i = 0; i < bytes.length; i += RYNK_HID_REPORT_SIZE) {
        const report = new Uint8Array(RYNK_HID_REPORT_SIZE);
        report.set(bytes.subarray(i, i + RYNK_HID_REPORT_SIZE));
        await this.device.sendReport(0, report);
      }
    };
    // Reports of two frames must not interleave.
    const done = this.queue.then(send);
    this.queue = done.catch(() => undefined);
    return done;
  }

  onData(cb: (chunk: Uint8Array) => void): () => void {
    const listener = (e: { data: DataView }) =>
      cb(new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength));
    this.device.addEventListener("inputreport", listener);
    return () => this.device.removeEventListener("inputreport", listener);
  }

  onDisconnect(cb: () => void): () => void {
    this.disconnectListeners.add(cb);
    return () => this.disconnectListeners.delete(cb);
  }

  /** Called by whoever watches navigator.hid's "disconnect" event. */
  disconnected(): void {
    for (const cb of this.disconnectListeners) cb();
  }

  async close(): Promise<void> {
    if (this.device.opened) await this.device.close();
  }
}
