import { execFileSync } from "node:child_process";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const PACKAGE = "@earendil-works/pi-coding-agent";
const versionOf = (file: string, build?: string): string | undefined => {
  try {
    const data: unknown = JSON.parse(readFileSync(file, "utf-8"));
    if (typeof data !== "object" || data === null || !("version" in data) || typeof data.version !== "string") {return undefined;}
    if (build !== undefined && (!("build" in data) || data.build !== build)) {return undefined;}
    return data.version;
  } catch {
    return undefined;
  }
};

// Only parse small scripts. In particular, never decode a native executable as UTF-8.
const namedPackage = (file: string): string | undefined => {
  const fd = openSync(file, "r");
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 16_384) {return undefined;}
    const header = Buffer.alloc(2);
    if (readSync(fd, header) !== 2 || !header.equals(Buffer.from("#!"))) {return undefined;}
    const bytes = Buffer.alloc(stat.size - 2);
    if (readSync(fd, bytes) !== bytes.length || bytes.includes(0)) {return undefined;}
    const script = bytes.toString("utf-8").replaceAll(/\$\{HOME\}|\$HOME/gu, homedir());
    const named = script.split(/[\s"'=]+/u).find((word) => word.includes(PACKAGE));
    if (named === undefined) {return undefined;}
    const vars = new Map<string, string>();
    for (const line of script.split("\n")) {
      const [key, value] = line.split("=");
      if (key !== undefined && value !== undefined) {vars.set(key, value);}
    }
    const root = named.slice(0, named.indexOf(PACKAGE) + PACKAGE.length);
    return root.replace(/^(?:\$\{(?<braced>\w+)\}|\$(?<plain>\w+))/u, (match: string, braced: string | undefined, plain: string) => vars.get(braced ?? plain) ?? match);
  } finally {
    closeSync(fd);
  }
};

const query = (command: string, args: string[], deadline: number, searchPath: string): string | undefined => {
  const timeout = Math.floor(deadline - performance.now());
  if (timeout < 1) {return undefined;}
  try {
    return execFileSync(command, args, { encoding: "utf-8", env: { ...process.env, PATH: searchPath }, killSignal: "SIGKILL", maxBuffer: 4096, stdio: ["ignore", "pipe", "ignore"], timeout }).trim() || undefined;
  } catch {
    return undefined;
  }
};

const resolveLauncher = (launcher: string, deadline: number, searchPath: string) => {
  const real = realpathSync(launcher);
  if (path.basename(real) !== "mise" && path.basename(path.dirname(launcher)) !== "shims") {return real;}
  const target = query("mise", ["which", "pi"], deadline, searchPath);
  return target !== undefined && existsSync(target) ? realpathSync(target) : real;
};

export const findPi = ({ PATH = "", PI_CODING_AGENT_DIR }: NodeJS.ProcessEnv) => {
  const deadline = performance.now() + 1500;
  const tried: string[] = [];
  const installed = (dir: string, version?: string) => {
    const file = path.join(dir, "package.json");
    tried.push(file);
    return version === undefined ? existsSync(file) : versionOf(file) === version;
  };
  if (PI_CODING_AGENT_DIR !== undefined && PI_CODING_AGENT_DIR !== "" && installed(PI_CODING_AGENT_DIR)) {return { dir: PI_CODING_AGENT_DIR, tried };}
  const launcher = PATH.split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, "pi")).find(existsSync);
  let version: string | undefined;
  if (launcher !== undefined) {
    tried.push(launcher);
    const real = resolveLauncher(launcher, deadline, PATH);
    if (real !== launcher) {tried.push(real);}
    // A pin identifies a specific patched build, not merely an npm version. Never
    // substitute a stock package (or another patch) with the same upstream version.
    const pin = /^(?<root>.+\/(?<build>(?<version>\d+\.\d+\.\d+)-p\d+))\/(?:mise-[^/]+\/pi\/pi|pi-p\d+)$/u.exec(real)?.groups;
    if (pin?.root !== undefined && pin.build !== undefined && pin.version !== undefined) {
      const candidate = path.join(pin.root, "candidate");
      const metadata = path.join(candidate, "BUILD");
      tried.push(metadata);
      version = versionOf(metadata, pin.build);
      const dir = path.join(candidate, "node_modules", PACKAGE);
      const matches = installed(dir, pin.version) && version === pin.version;
      return { dir: matches ? dir : null, tried, version: pin.build };
    }
    const at = real.indexOf(`${PACKAGE}/`);
    const dir = at === -1 ? namedPackage(real) : real.slice(0, at + PACKAGE.length);
    if (dir !== undefined && installed(dir)) {return { dir, tried };}
    version = query(launcher, ["--version"], deadline, PATH);
    if (version === undefined) {return { dir: null, tried, version };}
  }
  const global = query("npm", ["root", "-g"], deadline, PATH);
  if (global === undefined) {return { dir: null, tried, version };}
  const dir = path.join(global, PACKAGE);
  return { dir: installed(dir, version) ? dir : null, tried, version };
};
