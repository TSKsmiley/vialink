// SPDX-License-Identifier: GPL-2.0-or-later
// The sandbox a loaded extension runs in: an <iframe sandbox="allow-scripts">
// whose page (srcdoc) holds only the runtime (runtime.ts). The extension's file
// comes in by message and is imported as a module there.
//
// What keeps it apart from the rest of ViaLink:
// - sandbox without allow-same-origin: the page has an opaque origin, so it
//   can't reach ViaLink's page, its storage or the Tauri bridge, and WebHID
//   refuses it (no permission for an opaque origin; "hid" isn't delegated);
// - no allow-popups, allow-top-navigation, allow-forms, allow-modals or
//   allow-downloads;
// - a Content-Security-Policy with default-src 'none': no network (fetch,
//   images, fonts, frames), only its own inline and blob: scripts. A view whose
//   file lists sites in `network` may connect to those (connect-src), after the
//   user was warned; its core and manifest runs never may;
// - ViaLink's own page allows no frame from anywhere (frame-src 'none' in
//   index.html), so the extension can't navigate its frame to another site;
// - one MessageChannel to ViaLink, started only by the frame's first page,
//   and the session ends when the frame loads another page.
// - no WebRTC, which a Content-Security-Policy doesn't cover: the page removes
//   its constructors before the file runs, and lets no code run in a frame
//   inside it, which would have fresh ones (BOOT).
// Not stopped: WebKitGTK acts on <link rel="preconnect"> whatever the policy, so
// a file written to leak can put a little of what it sees in a host name.
// See docs/extensions.md, "What the sandbox stops".
// ViaLink-only.

import { SandboxSession, type SessionAccess, type SessionEvents } from "./host.ts";
import type { HostContext } from "../../../core/extensions/types.ts";
import { sandboxRuntime, type Job, type SandboxMode, type Snapshot } from "./runtime.ts";

/** The sandbox page's policy; `network` are the sites it may connect to (checked by manifestProblem). */
export function sandboxPolicy(network: readonly string[] = []): string {
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline' blob:",
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    "font-src data:",
    "media-src data: blob:",
    ...(network.length ? [`connect-src ${network.join(" ")}`] : []),
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");
}

/** Plain styles so an extension's view looks at home without any CSS of its own. */
const BASE_CSS = `
:root { color-scheme: light; --vl-text: #1c1c1c; --vl-accent: #0f766e;
  font: 14px/1.5 Inter, system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--vl-text); }
:root.dark { color-scheme: dark; }
html, body { margin: 0; background: transparent; }
a { color: var(--vl-accent); }
button, input, select, textarea { font: inherit; color: inherit; }
button { padding: 4px 10px; border-radius: 6px; cursor: pointer;
  border: 1px solid color-mix(in srgb, currentColor 22%, transparent);
  background: color-mix(in srgb, currentColor 5%, transparent); }
button:hover { background: color-mix(in srgb, currentColor 10%, transparent); }
input, select, textarea { padding: 4px 8px; border-radius: 6px; background: transparent;
  border: 1px solid color-mix(in srgb, currentColor 22%, transparent); }
:focus-visible { outline: 2px solid var(--vl-accent); outline-offset: 1px; }
table { border-collapse: collapse; }
th, td { text-align: left; padding: 4px 10px 4px 0;
  border-bottom: 1px solid color-mix(in srgb, currentColor 12%, transparent); }
`;

/**
 * The page's own script: closes WebRTC, then hands the runtime its environment.
 *
 * WebRTC is the one way out a Content-Security-Policy doesn't cover, so its
 * constructors go before the extension's file runs. A frame inside the page
 * would have fresh ones: the added policy (policies only ever add up, and
 * frames inherit them) stops inline scripts from here on, so no code runs there.
 */
const BOOT = `
for (const key of Object.getOwnPropertyNames(globalThis)) {
  if (/^(webkit|moz)?RTC/.test(key)) delete globalThis[key];
}
const noInline = document.createElement("meta");
noInline.httpEquiv = "Content-Security-Policy";
noInline.content = "script-src blob:";
document.head.append(noInline);
const started = new Promise((resolve) => {
  addEventListener("message", function once(e) {
    if (e.source !== parent || !e.data || e.data.vialink !== "start" || !e.ports[0]) return;
    removeEventListener("message", once);
    resolve({ port: e.ports[0], start: e.data.start });
  });
});
const theme = (t) => {
  if (!t) return;
  const root = document.documentElement;
  root.classList.toggle("dark", !!t.dark);
  root.style.setProperty("--vl-text", t.text);
  root.style.setProperty("--vl-accent", t.accent);
};
started.then(({ port, start }) => {
  theme(start.snapshot && start.snapshot.theme);
  port.addEventListener("message", (e) => e.data && e.data.t === "snapshot" && theme(e.data.snapshot.theme));
});
const env = {
  started,
  async importModule(source) {
    const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    try { return await import(url); } finally { URL.revokeObjectURL(url); }
  },
  root: document.getElementById("root"),
  watchHeight(report) {
    let last = -1;
    new ResizeObserver(() => {
      const px = Math.ceil(document.documentElement.getBoundingClientRect().height);
      if (px !== last) report((last = px));
    }).observe(document.documentElement);
  },
  watchErrors(report) {
    addEventListener("error", (e) => report(e.message || "Error"));
    addEventListener("unhandledrejection", (e) => report(String((e.reason && e.reason.message) || e.reason)));
  },
};
parent.postMessage({ vialink: "ready" }, "*");
`;

/** The sandbox's page; `network` as in {@link sandboxPolicy}. */
export function sandboxDocument(network: readonly string[] = []): string {
  const runtime = sandboxRuntime.toString().replace(/<\/(script)/gi, "<\\/$1");
  return (
    `<!doctype html><html><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${sandboxPolicy(network)}">` +
    `<style>${BASE_CSS}</style></head><body><div id="root"></div>` +
    `<script type="module">${BOOT}\n(${runtime})(env);</script></body></html>`
  );
}

/** Light or dark, and the text and accent colours where `place` is, for extension views. */
export function currentTheme(place: Element = document.body): Snapshot["theme"] {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  return {
    dark: root.getAttribute("data-mode") === "dark",
    text: getComputedStyle(place).color || "#1c1c1c",
    accent:
      style.getPropertyValue("--vl-accent-link").trim() ||
      style.getPropertyValue("--vl-accent").trim() ||
      "#0f766e",
  };
}

export interface SandboxOptions {
  mode: SandboxMode;
  source: string;
  /** The extension's context; null when only reading the manifest. */
  ctx: HostContext | null;
  /** The extension's name (or file name before it has one), for messages. */
  name: string;
  /** Where the frame goes. */
  container: HTMLElement;
  /** Kept out of sight (manifest and core runs). */
  hidden?: boolean;
  /** Sites it may connect to: only a view's, only after the user agreed. */
  network?: readonly string[];
  events?: SessionEvents;
  /** What it may do beyond the calls every sandbox has. */
  access?: SessionAccess;
}

export interface Sandbox {
  readonly frame: HTMLIFrameElement;
  /** Sends the latest board, keymap and state (when changed). */
  sync(): void;
  /** Asks the extension to do something (SandboxSession.run). */
  run(job: Job): Promise<unknown>;
  /** True while a question of the extension's is open. */
  readonly asking: boolean;
  /** Ends the session and removes the frame. */
  dispose(): void;
}

/** Opens a sandbox for one extension file in `container`. */
export function openSandbox(options: SandboxOptions): Sandbox {
  const { container, ctx, name, events = {} } = options;
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("title", name);
  frame.setAttribute("referrerpolicy", "no-referrer");
  // No delegated powers: not WebHID, not anything else a policy can grant.
  frame.setAttribute("allow", "hid 'none'; usb 'none'; serial 'none'; bluetooth 'none'");
  frame.style.border = "0";
  frame.style.display = "block";
  frame.style.width = "100%";
  if (options.hidden) {
    frame.style.position = "fixed";
    frame.style.width = frame.style.height = "1px";
    frame.style.left = "-10000px";
    frame.setAttribute("aria-hidden", "true");
    frame.tabIndex = -1;
  }
  const theme = () => currentTheme(container);
  frame.style.colorScheme = theme().dark ? "dark" : "light";

  let session: SandboxSession | null = null;
  let loads = 0;
  let disposed = false;
  const fail = (message: string) => events.onError?.(message);

  const onMessage = (e: MessageEvent) => {
    if (e.source !== frame.contentWindow || session || disposed) return;
    const data = e.data as { vialink?: unknown } | null;
    if (!data || data.vialink !== "ready") return;
    const channel = new MessageChannel();
    session = new SandboxSession(ctx, name, channel.port1, theme, events, options.access);
    frame.contentWindow!.postMessage(
      { vialink: "start", start: { mode: options.mode, source: options.source, ...session.start() } },
      "*",
      [channel.port2],
    );
  };
  const onLoad = () => {
    // The first load is the sandbox's own page; another one means it went elsewhere.
    if (++loads > 1) {
      dispose();
      fail("It left its page, so it was stopped.");
    }
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    window.removeEventListener("message", onMessage);
    frame.removeEventListener("load", onLoad);
    session?.dispose();
    frame.remove();
  };

  window.addEventListener("message", onMessage);
  frame.addEventListener("load", onLoad);
  frame.srcdoc = sandboxDocument(options.network);
  container.append(frame);
  return {
    frame,
    sync: () => {
      frame.style.colorScheme = theme().dark ? "dark" : "light";
      session?.sync();
    },
    run: (job) => session?.run(job) ?? Promise.reject(new Error("It has stopped.")),
    get asking() {
      return session?.isAsking ?? false;
    },
    dispose,
  };
}

/** Opens a sandbox: openSandbox, or a stand-in in tests (which have no real frames). */
export type SandboxOpener = (options: SandboxOptions) => Sandbox;

/** How long a manifest read, a probe or a hook handler may take. */
export const RUN_TIMEOUT_MS = 5000;

/**
 * Reads an extension file's manifest in a hidden sandbox; rejects with its
 * error, or when it takes longer than {@link RUN_TIMEOUT_MS}.
 */
export function readManifest(source: string, name: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      sandbox.dispose();
      reject(new Error(`It didn't answer within ${RUN_TIMEOUT_MS / 1000} seconds.`));
    }, RUN_TIMEOUT_MS);
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      // Let the reply to its last call go out before the port closes.
      queueMicrotask(() => sandbox.dispose());
      settle();
    };
    const sandbox = openSandbox({
      mode: "manifest",
      source,
      ctx: null,
      name,
      container: document.body,
      hidden: true,
      events: {
        onResult: (value) => finish(() => resolve(value)),
        onError: (message) => finish(() => reject(new Error(message))),
      },
    });
  });
}
