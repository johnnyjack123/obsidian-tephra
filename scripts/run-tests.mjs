// Bundles every tests/*.test.ts file with esbuild and runs them with the Node test runner.
// Only pure modules (no "obsidian" import) can be tested this way.
import esbuild from "esbuild";
import { readdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import process from "node:process";

const outdir = ".test-build";
rmSync(outdir, { recursive: true, force: true });
const entryPoints = readdirSync("tests")
  .filter((f) => f.endsWith(".test.ts"))
  .map((f) => `tests/${f}`);

await esbuild.build({
  entryPoints,
  bundle: true,
  platform: "node",
  format: "esm",
  outdir,
  outExtension: { ".js": ".mjs" },
  logLevel: "warning",
});

const files = readdirSync(outdir).map((f) => `${outdir}/${f}`);
const result = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
process.exit(result.status ?? 1);
