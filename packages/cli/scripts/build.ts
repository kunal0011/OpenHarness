#!/usr/bin/env bun
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { BunPlugin } from "bun";

interface BuildCliBinaryOptions {
  target?: string;
  outfile: string;
  minify: boolean;
  sourcemap: boolean;
}

function parseArgs(argv: readonly string[]): BuildCliBinaryOptions {
  let target: string | undefined;
  let outfile = "dist/harness";
  let minify = false;
  let sourcemap = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--minify") {
      minify = true;
      continue;
    }
    if (arg === "--sourcemap") {
      sourcemap = true;
      continue;
    }
    if (arg.startsWith("--target=")) {
      target = arg.slice("--target=".length) || undefined;
      continue;
    }
    if (arg === "--target") {
      target = argv[i + 1];
      if (!target) {
        throw new Error("Missing value for --target");
      }
      i += 1;
      continue;
    }
    if (arg.startsWith("--outfile=")) {
      const val = arg.slice("--outfile=".length);
      if (!val) throw new Error("Missing value for --outfile");
      outfile = val;
      continue;
    }
    if (arg === "--outfile") {
      const val = argv[i + 1];
      if (!val) throw new Error("Missing value for --outfile");
      outfile = val;
      i += 1;
      continue;
    }
    throw new Error(`Unknown build argument: ${arg}`);
  }

  return { target, outfile, minify, sourcemap };
}

/** Stubs Ink's optional `react-devtools-core` dependency so `Bun.build({ compile })` succeeds offline and in binaries. */
const reactDevtoolsStubPlugin: BunPlugin = {
  name: "stub-react-devtools-core",
  setup(build) {
    build.onResolve({ filter: /^react-devtools-core$/ }, (args) => ({
      path: args.path,
      namespace: "harness-devtools-stub",
    }));
    build.onLoad(
      { filter: /.*/, namespace: "harness-devtools-stub" },
      () => ({
        contents:
          "export default { initialize() {}, connectToDevTools() {} };\n",
        loader: "js",
      }),
    );
  },
};

const options = parseArgs(process.argv.slice(2));
const entrypoint = resolve(import.meta.dir, "../src/index.ts");
const resolvedOutfile = resolve(process.cwd(), options.outfile);
mkdirSync(dirname(resolvedOutfile), { recursive: true });

const compileConfig = options.target
  ? {
      target: options.target as Bun.Build.Target,
      outfile: resolvedOutfile,
    }
  : {
      outfile: resolvedOutfile,
    };

const result = await Bun.build({
  entrypoints: [entrypoint],
  compile: compileConfig,
  minify: options.minify,
  sourcemap: options.sourcemap ? "linked" : "none",
  define: {
    "process.env.DEV": '"false"',
  },
  plugins: [reactDevtoolsStubPlugin],
});

if (!result.success) {
  for (const log of result.logs) {
    console.error(log);
  }
  process.exit(1);
}

console.log(`Built standalone CLI binary: ${resolvedOutfile}`);
