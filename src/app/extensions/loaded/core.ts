// SPDX-License-Identifier: GPL-2.0-or-later
// A loaded extension's core part while it runs on a keyboard: a hidden sandbox
// (sandbox.ts) that holds what its probe returned, handles the hook points its
// file lists, runs its scheduled tasks and works out its marks. A built-in
// extension does the same in ViaLink's page; the keyboard can't tell them apart.
//
// The sandbox is untrusted: what a handler answers is checked here before
// ViaLink acts on it, and one that doesn't answer in time is stopped.
// ViaLink-only.

import type { HookHandler } from "../../../core/extensions/hooks.ts";
import type { HostContext } from "../../../core/extensions/types.ts";
import type { LayerWrite } from "../../../core/layers.ts";
import { jsonCopy } from "./host.ts";
import type { HookOutcome, ManifestInfo, Marks } from "./runtime.ts";
import { RUN_TIMEOUT_MS, type Sandbox, type SandboxOpener } from "./sandbox.ts";

const NO_MARKS: Marks = { keycap: {}, layerCard: {} };
const MAX_REASON = 300;
/** How long a probe that reads from the keyboard may take. */
const DEVICE_PROBE_TIMEOUT_MS = 20_000;
/** Most vetoes or questions one handler may give. */
const MAX_REASONS = 5;

/** The state ViaLink keeps for a running loaded extension; its own state lives in the sandbox. */
export class CoreRun {
  marks: Marks = NO_MARKS;
  sandbox: Sandbox | null = null;
  /** True once it stopped, by itself or because the extension was turned off. */
  stopped = false;
  /** How often the extension said it changed (ctx.changed), so its view asks again. */
  revision = 0;

  constructor(
    private readonly name: string,
    private readonly ctx: HostContext,
  ) {}

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.marks = NO_MARKS;
    this.sandbox?.dispose();
  }

  /** Stops it for good and says so. */
  fail(reason: string): void {
    if (this.stopped) return;
    this.stop();
    this.ctx.notify.error(
      `${this.name} stopped working: ${reason} Turn it off and on in Extensions to start it again.`,
    );
    this.ctx.changed();
  }

  /** A member of what the probe returned, for the extension's view: calls it, or reads it. */
  callState(name: string, args: unknown[]): Promise<unknown> {
    if (this.stopped || !this.sandbox) return Promise.reject(new Error("The extension has stopped."));
    return this.sandbox.run({ what: "state", name, args });
  }

  /** Has hook handler `n` handle `event`; null when the extension has stopped. */
  async hook(n: number, event: object, plan?: unknown): Promise<HookOutcome | null> {
    if (this.stopped || !this.sandbox) return null;
    const fields = Object.entries(event);
    const answer = this.sandbox.run({
      what: "hook",
      n,
      event: jsonCopy(Object.fromEntries(fields.filter(([, v]) => typeof v !== "function")), "The event"),
      plan,
      can: fields.filter(([, v]) => typeof v === "function").map(([k]) => k),
    });
    const out = (await this.inTime(answer)) as Partial<HookOutcome> | null;
    const reasons = (list: unknown) =>
      (Array.isArray(list) ? list : [])
        .slice(0, MAX_REASONS)
        .map((x) => (typeof x === "string" ? x.slice(0, MAX_REASON) : "no reason given"));
    return {
      vetoes: reasons(out?.vetoes),
      confirms: reasons(out?.confirms),
      puts: Array.isArray(out?.puts) ? out.puts : [],
      plan: out?.plan,
    };
  }

  /**
   * `answer`, unless it takes longer than {@link RUN_TIMEOUT_MS} (not counting
   * the time a question to the user is open): then the extension is stopped, so
   * it can't hold up the user's work.
   */
  private inTime<T>(answer: Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const late = () => {
        if (this.sandbox?.asking) {
          timer = setTimeout(late, RUN_TIMEOUT_MS);
          return;
        }
        const reason = `it didn't answer within ${RUN_TIMEOUT_MS / 1000} seconds.`;
        reject(new Error(reason));
        this.fail(reason);
      };
      let timer = setTimeout(late, RUN_TIMEOUT_MS);
      answer.then(resolve, reject).finally(() => clearTimeout(timer));
    });
  }
}

/**
 * Starts the core part of a loaded extension: runs its probe and resolves with
 * the running extension, or null when the probe said no. It stops with the
 * extension (ctx.onStop). Rejects when the file fails or doesn't answer in time.
 */
export async function startCore(
  open: SandboxOpener,
  info: Pick<ManifestInfo, "name" | "group">,
  source: string,
  ctx: HostContext,
): Promise<CoreRun | null> {
  const run = new CoreRun(info.name, ctx);
  const device = info.group !== "compatible";
  // Reading a lot from the keyboard takes a while.
  const timeout = device ? DEVICE_PROBE_TIMEOUT_MS : RUN_TIMEOUT_MS;
  const watched: HostContext = {
    ...ctx,
    changed: () => {
      run.revision++;
      ctx.changed();
    },
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const runs = await new Promise<unknown>((resolve, reject) => {
      ctx.onStop(() => {
        run.stop();
        reject(new Error("It was turned off."));
      });
      timer = setTimeout(
        () => reject(new Error(`It didn't answer within ${timeout / 1000} seconds.`)),
        timeout,
      );
      let started = false;
      let told = "";
      run.sandbox = open({
        mode: "core",
        source,
        ctx: watched,
        access: { device },
        name: info.name,
        container: document.body,
        hidden: true,
        events: {
          onResult: (value) => {
            started = true;
            resolve(value);
          },
          onMarks: (marks) => {
            if (run.stopped) return;
            run.marks = marks;
            if (started) ctx.changed();
          },
          onError: (message) => {
            if (!started) reject(new Error(message));
            // The same error on every tick of a task is said once.
            else if (message !== told && !run.stopped) {
              told = message;
              ctx.notify.error(`${info.name}: ${message}`);
            }
          },
        },
      });
    });
    if (runs !== true) {
      run.stop();
      return null;
    }
  } catch (err) {
    run.stop();
    throw err;
  } finally {
    clearTimeout(timer);
  }
  // Changes come in bursts (a paste writes many keys): one message for each.
  let queued = false;
  ctx.onChange(() => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (!run.stopped) run.sandbox?.sync();
    });
  });
  return run;
}

function isLayerWrites(plan: unknown): plan is LayerWrite[] {
  const code = (x: unknown) => Number.isInteger(x) && (x as number) >= 0 && (x as number) <= 0xffff;
  const index = (x: unknown) => Number.isInteger(x) && (x as number) >= 0;
  return (
    Array.isArray(plan) &&
    plan.every((w: Partial<Record<string, unknown>> | null) => {
      if (!w || !code(w.from) || !code(w.to)) return false;
      if (w.kind === "key") return index(w.row) && index(w.col);
      return w.kind === "encoder" && index(w.index) && (w.direction === 0 || w.direction === 1);
    })
  );
}

/**
 * The hook points a loaded extension may handle, and how to tell that a plan its
 * filter gives back is one; null where there is no plan to filter.
 */
export const LOADED_HOOKS: Readonly<Record<string, ((plan: unknown) => boolean) | null>> = {
  "layer.clear": isLayerWrites,
  "layer.swap": (plan) => {
    const p = plan as { toA?: unknown; toB?: unknown } | null;
    return !!p && typeof p === "object" && isLayerWrites(p.toA) && isLayerWrites(p.toB);
  },
  "layer-sharing.paste": isLayerWrites,
  "layer-sharing.share-text": null,
};

/** The hook handlers of a loaded extension: each passes the event to its sandbox. */
export function hookHandlers(info: Pick<ManifestInfo, "name" | "hooks">): HookHandler[] {
  return info.hooks.map(({ hook, phase }, n): HookHandler => {
    switch (phase) {
      case "before":
        return {
          hook,
          phase,
          run: async (event, _ctx, state) => {
            const out = await (state as CoreRun).hook(n, event as object);
            out?.vetoes.forEach((reason) => event.preventDefault(reason));
            out?.confirms.forEach((message) => event.requireConfirm(`${info.name}: ${message}`));
          },
        };
      case "filter":
        return {
          hook,
          phase,
          run: async (plan, event, _ctx, state) => {
            const out = await (state as CoreRun).hook(n, event as object, plan);
            if (!out) return plan;
            const answer = jsonCopy(out.plan ?? null, `${info.name}'s plan`);
            const { plan: next, warnings } = (
              answer && typeof answer === "object" && "plan" in answer && "warnings" in answer
                ? answer
                : { plan: answer, warnings: [] }
            ) as { plan: unknown; warnings: unknown };
            if (!LOADED_HOOKS[hook]?.(next)) throw new Error(`${info.name} gave back a plan that isn't one.`);
            const said = Array.isArray(warnings) ? warnings.filter((w) => typeof w === "string") : [];
            return { plan: next, warnings: said.slice(0, MAX_REASONS).map((w) => w.slice(0, MAX_REASON)) };
          },
        };
      case "after":
        return {
          hook,
          phase,
          run: async (event, _ctx, state) => {
            const out = await (state as CoreRun).hook(n, event as object);
            const put = (event as { put?: (value: unknown) => void }).put;
            for (const value of out?.puts ?? []) put?.(jsonCopy(value, "What it shares"));
          },
        };
    }
  });
}
