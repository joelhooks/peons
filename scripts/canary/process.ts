import { execFileSync } from "node:child_process";

export const commandEnv = () => {
  const env = { ...process.env };
  delete env.CANARY_CALLER_IDENTITY;
  delete env.MISCHIEF_BOX_KEY;
  return env;
};

const quote = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;

export const checkMirror = (input: { mirror: string; pin: string; sshHost: string | undefined }) => {
  const { mirror, pin, sshHost } = input;
  const options = { encoding: "utf-8", env: commandEnv(), timeout: 60_000 } as const;
  if (sshHost !== undefined) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(sshHost)) {
      throw new Error("CANARY_MIRROR_SSH must be a configured SSH alias, not options or shell syntax.");
    }
    return execFileSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", sshHost, "sh -s"], {
      ...options,
      input: `set -eu\nmirror=${quote(mirror)}\npin=${quote(pin)}\ngit --no-replace-objects -C "$mirror" fetch --prune origin >&2\ngit --no-replace-objects -C "$mirror" merge-base --is-ancestor "$pin" refs/heads/main\ngit --no-replace-objects -C "$mirror" rev-parse refs/heads/main\n`,
    }).trim();
  }
  const git = (...args: string[]) => execFileSync("git", ["--no-replace-objects", "-C", mirror, ...args], options).trim();
  git("fetch", "--prune", "origin");
  git("merge-base", "--is-ancestor", pin, "refs/heads/main");
  return git("rev-parse", "refs/heads/main");
};
