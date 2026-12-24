// SPDX-License-Identifier: GPL-2.0-or-later
// A loaded extension's view (loaded.tsx): its sandbox in the editor, sized to
// its page, kept up to date with the keyboard. ViaLink-only.

import { useEffect, useRef, useState } from "react";
import type { PanelProps } from "../registry.tsx";
import type { CoreRun } from "./core.ts";
import { openSandbox, type Sandbox } from "./sandbox.ts";
import { siteList, type LoadedRecord } from "./store.ts";

/**
 * A loaded extension's view: its sandbox, as tall as its page, with a line
 * saying where it came from. Restarts when the file is replaced.
 */
export function LoadedView({ record, ctx, state }: PanelProps & { record: LoadedRecord }) {
  const box = useRef<HTMLDivElement>(null);
  const sandbox = useRef<Sandbox | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // The sandbox answers through the context of the first render: the same
  // keyboard and extension (a new connection draws a new editor).
  const context = useRef(ctx);
  // Its core part's state, or {} for a file with only a view.
  const core = useRef(state as Partial<CoreRun>);

  useEffect(() => {
    const s = openSandbox({
      mode: "view",
      source: record.source,
      network: record.network,
      ctx: context.current,
      access: {
        callState: (name, args) =>
          core.current.callState?.(name, args) ??
          Promise.reject(new Error("The extension has no probe, so no state.")),
        revision: () => core.current.revision ?? 0,
      },
      name: record.name,
      container: box.current!,
      events: {
        onError: (m) => setProblem(m),
        onHeight: (px) => {
          s.frame.style.height = `${Math.max(px, 40)}px`;
        },
      },
    });
    s.frame.style.height = "120px";
    sandbox.current = s;
    // Light and dark follow ViaLink's switch.
    const theme = new MutationObserver(() => s.sync());
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-mode"] });
    return () => {
      theme.disconnect();
      s.dispose();
      sandbox.current = null;
    };
  }, [record]);

  // Each render follows a change on the keyboard: pass it on.
  useEffect(() => sandbox.current?.sync());

  return (
    <div className="flex max-w-[960px] flex-col gap-3">
      <div ref={box} />
      {problem && (
        <p role="alert" className="m-0 text-sm text-kumo-danger">
          {record.name} stopped working: {problem}
        </p>
      )}
      <p className="m-0 text-[12px] text-kumo-subtle">
        {record.name} {record.version}, loaded from {record.fileName}. It runs sealed off from ViaLink.{" "}
        {record.group === "compatible"
          ? "It can change keys, which you can undo, but it can’t send its own commands to the keyboard."
          : "You allowed it to send commands to the keyboard."}{" "}
        {record.network.length
          ? `It connects to ${siteList(record.network)}.`
          : "It isn’t allowed on the internet."}
      </p>
    </div>
  );
}
