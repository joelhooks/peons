// One sweep at a time, by flock(1). The sweep re-executes itself under `flock --nonblock` on the lock
// file; the kernel drops the lock when the process dies, so a crash, OOM kill or reboot can never
// leave a stale lock behind, and an empty or garbled lock file means nothing.
import { spawnSync } from "node:child_process";

export const LOCK_HELD_ENV = "UPSTREAM_WATCH_LOCK_HELD";
/** Exit code when another sweep holds the lock (EX_TEMPFAIL). */
export const LOCK_BUSY = 75;

/**
 * Returns null when this process already runs under the lock (carry on). Otherwise runs `argv`
 * under the lock and returns its exit code, or LOCK_BUSY if another holder has it.
 */
export const runUnderLock = (lockPath: string, argv: readonly string[]): number | null => {
  if (process.env[LOCK_HELD_ENV] === lockPath) {
    return null;
  }
  const [command, ...rest] = argv;
  if (command === undefined) {
    throw new Error("runUnderLock needs a command");
  }
  const result = spawnSync("flock", ["--nonblock", "--conflict-exit-code", String(LOCK_BUSY), lockPath, command, ...rest], {
    env: { ...process.env, [LOCK_HELD_ENV]: lockPath },
    stdio: "inherit",
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  return result.status ?? 1;
};
