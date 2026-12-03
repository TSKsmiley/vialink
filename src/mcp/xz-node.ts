// SPDX-License-Identifier: GPL-2.0-or-later
// Stand-in for the "xz-decompress" package in the MCP server's bundle
// (scripts/bundle_mcp.mjs maps the import here), so the bundle needs no
// node_modules. It offers the one thing definition.ts uses,
// `new XzReadableStream(stream)`, by piping the bytes through the system's
// `xz -dc` (xz-utils, on every mainstream Linux), or Python's lzma module
// when there is no xz binary. Only the keyboard's vial.json is decompressed
// this way, once per connect.

import { spawnSync } from "node:child_process";

function decompress(data: Uint8Array): Uint8Array {
  const tries: [string, string[]][] = [
    ["xz", ["-dc"]],
    [
      "python3",
      ["-I", "-c", "import lzma,sys;sys.stdout.buffer.write(lzma.decompress(sys.stdin.buffer.read()))"],
    ],
  ];
  const errors: string[] = [];
  for (const [cmd, args] of tries) {
    const run = spawnSync(cmd, args, { input: data, maxBuffer: 64 * 1024 * 1024 });
    if (run.error) {
      errors.push(`${cmd}: ${run.error.message}`);
      continue;
    }
    if (run.status === 0) return new Uint8Array(run.stdout);
    errors.push(`${cmd}: ${run.stderr.toString().trim() || `exit status ${run.status}`}`);
  }
  throw new Error(`Could not decompress the keyboard definition (install xz-utils): ${errors.join("; ")}`);
}

/** The keyboard's definition as a stream, decompressed once the input stream ends. */
class XzReadableStream extends ReadableStream<Uint8Array> {
  constructor(input: ReadableStream<Uint8Array>) {
    super({
      async start(controller) {
        const reader = input.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          size += value.length;
        }
        const all = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          all.set(chunk, offset);
          offset += chunk.length;
        }
        try {
          controller.enqueue(decompress(all));
          controller.close();
        } catch (err) {
          controller.error(err);
        }
      },
    });
  }
}

export default { XzReadableStream };
