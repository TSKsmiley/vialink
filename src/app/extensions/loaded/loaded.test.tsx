// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-2.0-or-later
// Loaded extensions in ViaLink: the store, the extensions the keyboard runs
// (loaded.tsx), the Extensions dialog's Load and Remove, and the settings that
// wall the sandbox in. jsdom has no real frames, so the hidden sandbox runs are
// stand-ins here (runtime.test.ts covers the runtime itself).
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Keyboard } from "../../../core/keyboard.ts";
import { SimulatedKeyboard } from "../../../core/sim/simulatedKeyboard.ts";
import { RequestQueue } from "../../../core/transport/queue.ts";
import { ExtensionsDialog } from "../../components/ExtensionsDialog.tsx";
import { activePanels, enabledExtensions } from "../registry.tsx";
import { loadedExtensions, loadedProblem, setSandboxOpenerForTests } from "./loaded.tsx";
import type { ManifestInfo } from "./runtime.ts";
import { openSandbox, sandboxDocument, sandboxPolicy, type SandboxOpener } from "./sandbox.ts";
import { keepRecord, loadedRecords, resetRecordsForTests, type LoadedRecord } from "./store.ts";

const INFO: ManifestInfo = {
  id: "me.key-notes",
  name: "Key notes",
  version: "1.0.0",
  description: "Write a note on any key.",
  view: "Key notes",
  probe: true,
  network: [],
  requires: [],
  optional: [],
  conflicts: [],
  hooks: [],
  marks: false,
  group: "compatible",
  commands: [],
  firmware: null,
};
const record = (more: Partial<LoadedRecord> = {}): LoadedRecord => ({
  ...INFO,
  source: "export default {}",
  fileName: "key-notes.js",
  loadedAt: 1,
  ...more,
});

let probeAnswer: () => Promise<unknown> = async () => true;

/** A sandbox that answers its probe with probeAnswer. */
const openStandIn: SandboxOpener = ({ events }) => {
  probeAnswer().then(
    (value) => events?.onResult?.(value),
    (err: Error) => events?.onError?.(err.message),
  );
  return {
    frame: document.createElement("iframe"),
    sync: () => undefined,
    run: async () => null,
    asking: false,
    dispose: () => undefined,
  };
};

beforeEach(() => {
  localStorage.clear();
  resetRecordsForTests();
  probeAnswer = async () => true;
  setSandboxOpenerForTests(openStandIn);
});
afterEach(() => {
  cleanup();
  setSandboxOpenerForTests(null);
});

async function board(extensions = enabledExtensions(new Set())) {
  const sim = new SimulatedKeyboard({
    compressedDefinition: new Uint8Array(
      readFileSync(resolve(process.cwd(), "fixtures/definitions/test_2x2_encoder.vial.json.xz")),
    ),
    rows: 2,
    cols: 2,
    layers: 2,
    encoderCount: 1,
  });
  await sim.open();
  return Keyboard.load(new RequestQueue(sim, { retryDelayMs: 0 }), { extensions });
}

describe("loaded extensions", () => {
  it("run on the keyboard like built-in ones, with their view in the editor", async () => {
    keepRecord(record());
    expect(loadedExtensions().map((e) => [e.id, e.group])).toEqual([["me.key-notes", "compatible"]]);
    const kb = await board();
    expect(kb.extensionStatus("me.key-notes").kind).toBe("active");
    expect(activePanels(kb).map((p) => p.panel.title)).toContain("Key notes");
    // Kept in this browser for the next visit.
    resetRecordsForTests();
    expect(loadedRecords().map((r) => r.id)).toEqual(["me.key-notes"]);
  });

  it("stay off where the probe says no or fails, and say why it failed", async () => {
    keepRecord(record());
    probeAnswer = async () => false;
    expect((await board()).extensionStatus("me.key-notes").kind).toBe("unsupported");
    expect(loadedProblem("me.key-notes")).toBeNull();
    probeAnswer = async () => {
      throw new Error("It didn't answer within 5 seconds.");
    };
    expect((await board()).extensionStatus("me.key-notes").kind).toBe("unsupported");
    expect(loadedProblem("me.key-notes")).toBe("It didn't answer within 5 seconds.");
  });

  it("a replaced file replaces the extension", () => {
    keepRecord(record());
    keepRecord(record({ version: "1.1.0", loadedAt: 2 }));
    expect(loadedRecords().map((r) => r.version)).toEqual(["1.1.0"]);
    expect(loadedExtensions()).toHaveLength(1);
  });
});

function Harness({ keyboard, inspect }: { keyboard: Keyboard; inspect: () => Promise<ManifestInfo> }) {
  const [disabled, setDisabled] = useState(new Set<string>());
  const [error, setError] = useState("");
  return (
    <>
      <ExtensionsDialog
        disabled={disabled}
        onChange={setDisabled}
        keyboard={keyboard}
        onError={setError}
        onClose={() => undefined}
        inspect={inspect}
      />
      <p data-testid="error">{error}</p>
    </>
  );
}

const choose = (name = "key-notes.js") =>
  fireEvent.change(screen.getByLabelText("Extension file"), {
    target: { files: [new File(["export default {}"], name, { type: "text/javascript" })] },
  });

describe("Extensions dialog: loading from a file", () => {
  it("says what the extension can do, loads it on Load and runs it on the keyboard", async () => {
    const kb = await board([]);
    render(<Harness keyboard={kb} inspect={async () => INFO} />);
    const section = screen.getByRole("group", { name: "Loaded from files" });
    expect(within(section).getByRole("button", { name: "Load extension…" })).toBeTruthy();

    choose();
    const offer = await screen.findByRole("alertdialog", { name: "Load an extension" });
    expect(offer.textContent).toContain("Load Key notes 1.0.0?");
    expect(offer.textContent).toContain("can’t send its own commands to the keyboard.");
    expect(offer.textContent).toContain("It isn’t allowed on the internet.");
    expect(offer.textContent).toContain("It adds “Key notes” to the editor.");
    fireEvent.click(within(offer).getByRole("button", { name: "Load" }));

    await waitFor(() => expect(kb.extensionStatus("me.key-notes").kind).toBe("active"));
    const item = within(section).getByText("Key notes").closest("li")!;
    expect(item.textContent).toContain("From key-notes.js");
    await waitFor(() => expect(item.textContent).toContain("Active on this keyboard."));
  });

  it("asks before replacing, and Remove stops it and forgets the file", async () => {
    keepRecord(record());
    const kb = await board();
    render(<Harness keyboard={kb} inspect={async () => ({ ...INFO, version: "2.0.0" })} />);

    choose();
    const offer = await screen.findByRole("alertdialog", { name: "Load an extension" });
    expect(offer.textContent).toContain("Replace Key notes 1.0.0 with version 2.0.0?");
    fireEvent.click(within(offer).getByRole("button", { name: "Replace" }));
    await waitFor(() => expect(loadedRecords()[0].version).toBe("2.0.0"));

    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    const question = screen.getByRole("alertdialog", { name: "Remove an extension" });
    fireEvent.click(within(question).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(kb.extensionStatus("me.key-notes").kind).toBe("off"));
    expect(loadedRecords()).toEqual([]);
    expect(screen.queryByText("Key notes")).toBeNull();
  });

  it("warns before loading a file that uses the internet, and says which sites", async () => {
    const kb = await board([]);
    const weather = { ...INFO, network: ["https://api.example.com", "https://example.org"] };
    render(<Harness keyboard={kb} inspect={async () => weather} />);
    choose();
    const offer = await screen.findByRole("alertdialog", { name: "Load an extension" });
    const warning = within(offer).getByRole("note");
    expect(warning.textContent).toContain("Use the internet.");
    expect(warning.textContent).toContain("connects to api.example.com and example.org");
    expect(warning.textContent).toContain("layout and keymap");
    expect(offer.textContent).not.toContain("isn’t allowed on the internet");
    fireEvent.click(within(offer).getByRole("button", { name: "Allow and load" }));
    await waitFor(() => expect(loadedRecords()[0]?.network).toEqual(weather.network));
    const item = screen.getByText("Key notes").closest("li")!;
    expect(item.textContent).toContain("connects to api.example.com and example.org.");
  });

  it("a new version that adds a site says so; one without sites says it stays offline", async () => {
    keepRecord(record({ network: ["https://api.example.com"] }));
    const kb = await board();
    const next = {
      ...INFO,
      version: "2.0.0",
      network: ["https://api.example.com", "https://cdn.example.com"],
    };
    const { unmount } = render(<Harness keyboard={kb} inspect={async () => next} />);
    choose();
    let offer = await screen.findByRole("alertdialog", { name: "Load an extension" });
    expect(within(offer).getByRole("note").textContent).toContain("New in this version: cdn.example.com.");
    unmount();

    render(<Harness keyboard={kb} inspect={async () => INFO} />);
    choose();
    offer = await screen.findByRole("alertdialog", { name: "Load an extension" });
    expect(within(offer).queryByRole("note")).toBeNull();
    expect(offer.textContent).toContain("It isn’t allowed on the internet.");
  });

  it("asks for the permission to send commands, with Cancel in focus, and keeps it out until allowed", async () => {
    keepRecord(record());
    const kb = await board();
    const names: ManifestInfo = {
      ...INFO,
      version: "2.0.0",
      group: "nonstandard",
      firmware: { label: "Fork", url: "https://example.com" },
      commands: [{ name: "Get layer name", kind: "read", bytes: [0xfe, 0x0d, 0x09] }],
    };
    render(<Harness keyboard={kb} inspect={async () => names} />);
    choose();
    const offer = await screen.findByRole("alertdialog", { name: "Load an extension" });
    const ask = within(offer).getByRole("note", { name: "Permissions" });
    expect(ask.querySelector("svg")).toBeTruthy();
    expect(ask.textContent).toContain("Key notes needs this permission");
    expect(ask.textContent).toContain("Send commands to the keyboard.");
    expect(ask.textContent).toContain("passwords");
    expect(ask.textContent).toContain("commands of its own: Get layer name.");
    expect(ask.textContent).toContain("New in this version.");
    expect(ask.textContent).toContain("Do you want to allow it?");
    expect(offer.textContent).not.toContain("You can undo every change");
    expect(document.activeElement?.textContent).toBe("Cancel");
    fireEvent.click(within(offer).getByRole("button", { name: "Cancel" }));
    expect(loadedRecords()[0].group).toBe("compatible");

    choose();
    const again = await screen.findByRole("alertdialog", { name: "Load an extension" });
    fireEvent.click(within(again).getByRole("button", { name: "Allow and replace" }));
    await waitFor(() => expect(loadedExtensions()[0].group).toBe("nonstandard"));
    const item = screen.getByText("Key notes").closest("li")!;
    expect(item.textContent).toContain("can send commands to the keyboard");
  });

  it("asks before turning off an extension the file conflicts with", async () => {
    const kb = await board();
    const id = kb.activeExtensions[0].extension.id;
    const joins = {
      ...INFO,
      conflicts: [id],
      hooks: [{ hook: "layer.clear", phase: "after" as const }],
      marks: true,
    };
    render(<Harness keyboard={kb} inspect={async () => joins} />);
    choose();
    const offer = await screen.findByRole("alertdialog", { name: "Load an extension" });
    expect(offer.textContent).toContain("It joins in when you clear, swap, copy or paste layers");
    expect(offer.textContent).toContain("It can mark keys and layers in the editor.");
    fireEvent.click(within(offer).getByRole("button", { name: "Load" }));
    const question = await screen.findByRole("alertdialog", { name: "Turn extensions on or off" });
    expect(kb.extensionStatus(id).kind).toBe("active");
    fireEvent.click(within(question).getByRole("button", { name: "Yes" }));
    await waitFor(() => expect(kb.extensionStatus("me.key-notes").kind).toBe("active"));
    expect(kb.extensionStatus(id).kind).toBe("off");
  });

  it("says why a file can't be loaded", async () => {
    const kb = await board([]);
    render(<Harness keyboard={kb} inspect={async () => ({ ...INFO, id: "notes" })} />);
    choose("notes.js");
    await waitFor(() =>
      expect(screen.getByTestId("error").textContent).toMatch(
        /^notes\.js can't be loaded: The id "notes" must be/,
      ),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe("the sandbox's walls", () => {
  it("a frame with scripts only, no delegated device access, no network but the given sites", () => {
    const view = openSandbox({
      mode: "view",
      source: "",
      ctx: null,
      name: "Key notes",
      container: document.body,
      network: ["https://api.example.com"],
    });
    // Without allow-same-origin its origin is opaque: no ViaLink page, storage or Tauri bridge.
    expect(view.frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(view.frame.getAttribute("allow")).toBe("hid 'none'; usb 'none'; serial 'none'; bluetooth 'none'");
    expect(view.frame.srcdoc).toContain(`content="${sandboxPolicy(["https://api.example.com"])}"`);
    view.dispose();
    expect(view.frame.isConnected).toBe(false);

    expect(sandboxPolicy()).toMatch(/^default-src 'none'; /);
    expect(sandboxPolicy()).not.toContain("connect-src");
    expect(sandboxPolicy(["https://api.example.com"])).toContain("; connect-src https://api.example.com;");
    expect(sandboxPolicy()).not.toMatch(/'unsafe-eval'|\*|https?:(?!\/\/api)/);
  });

  it("the page removes WebRTC and stops inline scripts before the extension's file runs", () => {
    const page = sandboxDocument();
    const removed = page.indexOf("delete globalThis[key]");
    const closed = page.indexOf('noInline.content = "script-src blob:"');
    expect(removed).toBeGreaterThan(0);
    expect(closed).toBeGreaterThan(removed);
    expect(page.indexOf("await import(url)")).toBeGreaterThan(closed);
    // The page's own script must still get past the policy it starts with.
    expect(sandboxPolicy()).toContain("script-src 'unsafe-inline' blob:");
  });

  it("ViaLink's page allows no frames, so a sandbox can't navigate itself to another site", () => {
    const html = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="frame-src 'none'" />`);
  });
});
