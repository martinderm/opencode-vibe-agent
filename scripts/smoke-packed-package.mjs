// Installs the packed tarball into an empty directory and loads it the way the
// host would.
//
// This is the only check that proves the published artifact works: entry-point
// resolution, the dependency tree and the whole import graph come from the
// tarball, not from this checkout. It starts no Vibe child, so it makes no
// inference call.

import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { verifyReleaseArtifact } from "./lib/release-artifact.mjs";

const artifact = await verifyReleaseArtifact(process.argv[2] ?? "package-artifacts");
const manifest = JSON.parse(
  await readFile(path.resolve(import.meta.dirname, "..", "package.json"), "utf8"),
);

const expectedName = `${manifest.name}-${manifest.version}.tgz`;
if (artifact.filename !== expectedName) {
  throw new Error(`the artifact is ${artifact.filename}, but the package is ${expectedName}.`);
}

const bun = process.versions.bun ? process.execPath : "bun";

function run(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_update_notifier: "false",
      BUN_INSTALL_CACHE_DIR: path.join(cwd, ".bun-cache"),
    },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    throw new Error(`${command} ${args.join(" ")} failed in ${cwd}.`);
  }
  return result.stdout;
}

const probe = `
const resolved = import.meta.resolve("opencode-vibe-agent");
// The desktop app resolves the window entry by subpath and accepts only CommonJS, so an exports
// entry that does not resolve, or one pointing at the TypeScript source, is a surface that never
// runs. Nothing else in the release checks that.
const gui = import.meta.resolve("opencode-vibe-agent/gui-experimental");
if (!gui.endsWith("gui-experimental.cjs")) throw new Error("the gui entry resolved to " + gui);
const module = await import("opencode-vibe-agent");
const plugin = module.default;
if (!plugin || typeof plugin !== "object") throw new Error("the package has no default export object");
if (plugin.id !== "opencode-vibe-agent") throw new Error("plugin id is " + plugin.id);
if (typeof plugin.effect !== "function" && typeof plugin.setup !== "function") {
  throw new Error("the plugin definition has neither an effect nor a setup function");
}
for (const name of ["@opencode/plugin/effect", "effect", "@agentclientprotocol/sdk"]) await import(name);
console.log(JSON.stringify({
  resolved: resolved.replace(/^file:\\/\\//, ""),
  id: plugin.id,
  kind: typeof plugin.effect === "function" ? "effect" : "setup",
}));
`;

const directory = await mkdtemp(path.join(tmpdir(), "vibe-agent-smoke-"));

try {
  await writeFile(
    path.join(directory, "package.json"),
    `${JSON.stringify({ name: "vibe-agent-smoke", private: true, type: "module" }, null, 2)}\n`,
    "utf8",
  );

  console.log(`smoke: installing ${artifact.filename} into ${directory}`);
  run(bun, ["add", "--no-save", artifact.tarballPath], directory);

  const installed = path.join(directory, "node_modules", "opencode-vibe-agent");
  const required = [
    "package.json",
    "README.md",
    "LICENSE",
    "NOTICE",
    "src/plugin.ts",
    "src/runtime/job.ts",
    "src/gui-experimental.cjs",
  ];
  for (const file of required) {
    const info = await stat(path.join(installed, file));
    if (!info.isFile()) throw new Error(`${file} is not a file after installation.`);
  }

  const printed = run(bun, ["--eval", probe], directory);
  const line = printed
    .split("\n")
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith("{"))
    .pop();
  if (!line) throw new Error(`the smoke probe printed no result:\n${printed}`);

  const result = JSON.parse(line);
  // A file URL becomes `/C:/...` on Windows, so compare with one separator.
  const resolved = result.resolved.replaceAll("\\", "/");
  if (!/\/src\/plugin\.ts$/.test(resolved)) {
    throw new Error(`the package entry resolved to ${result.resolved}, not src/plugin.ts.`);
  }

  console.log(`smoke: resolved   ${result.resolved}`);
  console.log(`smoke: plugin id  ${result.id} (${result.kind})`);
  console.log(`smoke: bun        ${process.versions.bun ?? "not running under bun"}`);
  console.log("smoke: the packed artifact installs, resolves its entry point and loads.");
} finally {
  await rm(directory, { recursive: true, force: true });
}
