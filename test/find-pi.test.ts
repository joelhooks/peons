import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, it } from "vitest";

import { findPi } from "../extensions/pi/find-pi.ts";

let root: string;
beforeEach(() => {root = mkdtempSync(path.join(tmpdir(), "peons-pi-"));});
afterEach(() => {rmSync(root, { force: true, recursive: true });});

const install = (base: string, version = "1.2.3") => {
  const dir = path.join(base, "node_modules/@earendil-works/pi-coding-agent");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version }));
  return dir;
};

const candidate = (version?: string) => {
  const base = path.join(root, "1.2.3-p7");
  const bin = path.join(base, "mise-p7/pi");
  mkdirSync(bin, { recursive: true });
  const launcher = path.join(bin, "pi");
  writeFileSync(launcher, "\u007FELF\0");
  const dir = install(path.join(base, "candidate"), version);
  const metadata = path.join(base, "candidate/BUILD");
  writeFileSync(metadata, JSON.stringify({ build: "1.2.3-p7", version: "1.2.3" }));
  return { bin, dir, launcher, metadata };
};

it("expands a text launcher's install variable but prefers an explicit directory", () => {
  const dir = install(root);
  writeFileSync(path.join(root, "pi"), `#!/bin/sh\nROOT=${root}\nexec node "$ROOT/node_modules/@earendil-works/pi-coding-agent/dist/cli.js"`);
  expect(findPi({ PATH: root }).dir).toBe(dir);
  const override = install(path.join(root, "explicit"));
  expect(findPi({ PATH: root, PI_CODING_AGENT_DIR: override })).toEqual({ dir: override, tried: [path.join(override, "package.json")] });
});

it("ignores package strings in native binaries and oversized scripts", () => {
  const dir = install(root);
  const launcher = path.join(root, "pi");
  for (const prefix of ["\u007FELF", "#!/bin/sh\0", `#!/bin/sh\n${" ".repeat(20_000)}`]) {
    writeFileSync(launcher, `${prefix}\n${dir}`);
    expect(findPi({ PATH: root }).dir).toBeNull();
  }
  truncateSync(launcher, 256 * 1024 * 1024);
  const start = performance.now();
  expect(findPi({ PATH: root }).dir).toBeNull();
  expect(performance.now() - start).toBeLessThan(2000);
});

it("follows a pin directly, via a symlink, and through mise which pi", () => {
  const { bin, dir, launcher, metadata } = candidate();
  symlinkSync(launcher, path.join(root, "pi"));
  const shims = path.join(root, "shims");
  mkdirSync(shims);
  writeFileSync(path.join(shims, "pi"), "\u007FELF");
  writeFileSync(path.join(shims, "mise"), `#!/bin/sh\n[ "$*" = 'which pi' ] && echo '${launcher}'`, { mode: 0o755 });
  for (const PATH of [bin, root, shims]) {
    expect(findPi({ PATH })).toMatchObject({ dir, version: "1.2.3-p7" });
  }
  writeFileSync(metadata, JSON.stringify({ build: "1.2.3-p6", version: "1.2.3" }));
  expect(findPi({ PATH: bin }).dir).toBeNull();
});

it("reports the pin and paths rather than using mismatched declarations", () => {
  const { bin, dir, launcher, metadata } = candidate("1.2.2");
  expect(findPi({ PATH: bin })).toEqual({ dir: null, tried: [launcher, metadata, path.join(dir, "package.json")], version: "1.2.3-p7" });
});

it("checks the running version before accepting a global package for a native launcher", () => {
  symlinkSync(process.execPath, path.join(root, "pi"));
  writeFileSync(path.join(root, "npm"), `#!/bin/sh\necho '${root}/node_modules'`, { mode: 0o755 });
  const dir = install(root);
  expect(findPi({ PATH: root })).toMatchObject({ dir: null, version: process.version });
  install(root, process.version);
  expect(findPi({ PATH: root })).toMatchObject({ dir, version: process.version });
});

it("returns no package without any install", () => {
  expect(findPi({ PATH: root }).dir).toBeNull();
});
