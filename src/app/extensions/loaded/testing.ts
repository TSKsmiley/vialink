// SPDX-License-Identifier: GPL-2.0-or-later
// For tests: runs an extension object through the sandbox's runtime and
// ViaLink's end of it, without a frame (jsdom has no real ones).

import { SandboxSession } from "./host.ts";
import { sandboxRuntime } from "./runtime.ts";
import type { SandboxOpener } from "./sandbox.ts";

const THEME = { dark: false, text: "#000", accent: "#0f766e" };

/** openSandbox for `file` (a default export) without a frame: the real runtime and host over a MessageChannel. */
export const openHere =
  (file: object): SandboxOpener =>
  ({ mode, ctx, name, events, access }) => {
    const channel = new MessageChannel();
    const session = new SandboxSession(ctx, name, channel.port1, () => THEME, events, access);
    sandboxRuntime({
      started: Promise.resolve({ port: channel.port2, start: { mode, source: "", ...session.start() } }),
      importModule: async () => ({ default: file }),
      root: null,
    });
    return {
      frame: document.createElement("iframe"),
      sync: () => session.sync(),
      run: (job) => session.run(job),
      get asking() {
        return session.isAsking;
      },
      dispose: () => {
        session.dispose();
        channel.port2.close();
      },
    };
  };
