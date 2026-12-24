// SPDX-License-Identifier: GPL-2.0-or-later
// Bundles the MCP test server (src/mcp/devserver.ts: the tools on the demo
// keyboard, over HTTP, and the core they import) into one plain JavaScript
// file that runs with `node` alone, no node_modules. `pnpm mcp:dev` and the
// smoke test (scripts/mcp_smoke.mjs) run it. Nothing ships it: real
// keyboards are served by the desktop app (src-tauri/src/mcp.rs).
//
// A small bundler of its own, so ViaLink needs no esbuild or rollup for it:
// each module is compiled to CommonJS with TypeScript's transpileModule (the
// `typescript` devDependency) and wrapped in a function; a few lines of
// loader run them on demand. JSON files become modules, `?inline` imports a
// data: URL and `?raw` imports the file's text (as Vite does), Node built-ins come from Node, and the
// "xz-decompress" package is replaced by src/mcp/xz-node.ts.
//
//   node scripts/bundle_mcp.mjs [--entry src/mcp/devserver.ts] [--out <file>]

import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argOf = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const entry = argOf("--entry", "src/mcp/devserver.ts");
/** Where the bundle goes by default: out of the repository's tracked files. */
const DEFAULT_OUT = "node_modules/.cache/vialink-mcp/devserver.mjs";
const out = resolve(root, argOf("--out", DEFAULT_OUT));

/** Packages replaced by a module of ours (repo-relative). */
const ALIASES = { "xz-decompress": "src/mcp/xz-node.ts" };

function loadTypeScript() {
  try {
    return createRequire(join(root, "package.json"))("typescript");
  } catch {
    // No node_modules (e.g. a fresh clone): try a global TypeScript next to `tsc`.
    try {
      const tsc = realpathSync(execFileSync("which", ["tsc"], { encoding: "utf8" }).trim());
      return createRequire(tsc)(join(dirname(tsc), ".."));
    } catch {
      console.error("bundle_mcp: TypeScript not found. Run `pnpm install` first.");
      process.exit(1);
    }
  }
}

const ts = loadTypeScript();
const modules = new Map(); // id → wrapped source
const order = [];

function addModule(id) {
  if (modules.has(id)) return;
  modules.set(id, null);
  const file = join(root, id.replace(/\?(inline|raw)$/, ""));
  let code;
  if (id.endsWith("?inline")) {
    const data = readFileSync(file).toString("base64");
    code = `module.exports = { __esModule: true, default: ${JSON.stringify(`data:application/octet-stream;base64,${data}`)} };`;
  } else if (id.endsWith("?raw")) {
    code = `module.exports = { __esModule: true, default: ${JSON.stringify(readFileSync(file, "utf8"))} };`;
  } else if (id.endsWith(".json")) {
    code = `module.exports = ${JSON.stringify(JSON.parse(readFileSync(file, "utf8")))};`;
  } else {
    const source = readFileSync(file, "utf8");
    const { outputText } = ts.transpileModule(source, {
      fileName: file,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
        verbatimModuleSyntax: false,
        isolatedModules: true,
        removeComments: false,
        sourceMap: false,
      },
    });
    const deps = [];
    code = outputText.replace(/require\("([^"]+)"\)/g, (_, spec) => {
      const dep = resolveSpec(id, spec);
      if (!dep.startsWith("node:")) deps.push(dep);
      return `require(${JSON.stringify(dep)})`;
    });
    for (const dep of deps) addModule(dep);
  }
  modules.set(id, code);
  order.push(id);
}

function resolveSpec(from, spec) {
  if (spec.startsWith("node:")) return spec;
  if (ALIASES[spec]) return ALIASES[spec];
  if (!spec.startsWith(".")) {
    const builtins = new Set(createRequire(import.meta.url)("node:module").builtinModules);
    if (builtins.has(spec)) return `node:${spec}`;
    throw new Error(
      `${from}: imports the package "${spec}"; the MCP bundle can only use Node built-ins (add an alias)`,
    );
  }
  const [path, query] = spec.split("?");
  const id = relative(root, resolve(root, dirname(from), path))
    .split("\\")
    .join("/");
  if (query && query !== "inline" && query !== "raw")
    throw new Error(`${from}: unsupported import query ?${query}`);
  return query ? `${id}?${query}` : id;
}

addModule(entry);

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const body = order
  .map((id) => `${JSON.stringify(id)}: function (module, exports, require) {\n${modules.get(id)}\n}`)
  .join(",\n");

const bundle = `#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-only
// ViaLink MCP test server, bundled from https://github.com/tsksmiley/vialink (${entry}, ViaLink ${pkg.version}).
// Generated by scripts/bundle_mcp.mjs (pnpm mcp:bundle): do not edit by hand.
// ViaLink is distributed under GPL version 2 (a few files are GPL-2.0-only; see NOTICE.md).
import { createRequire as __createRequire } from "node:module";
const __nodeRequire = __createRequire(import.meta.url);
const __modules = {
${body}
};
const __cache = {};
function __require(id) {
  if (id.startsWith("node:")) return __nodeRequire(id);
  const cached = __cache[id];
  if (cached) return cached.exports;
  const module = (__cache[id] = { exports: {} });
  __modules[id].call(module.exports, module, module.exports, __require);
  return module.exports;
}
__require(${JSON.stringify(entry)});
`;

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, bundle);
chmodSync(out, 0o755);
console.error(
  `bundle_mcp: ${order.length} modules → ${relative(root, out)} (${Math.round(bundle.length / 1024)} KiB)`,
);
