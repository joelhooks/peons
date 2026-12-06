// One sweep at a time, locked on a file descriptor this process owns.
//
// Node has no flock(2), so we open the lock file ourselves and hand that descriptor to flock(1) as
// fd 3. flock(2) locks the open file description, which this process shares with the child; when
// flock(1) exits the lock stays held through our descriptor, and the kernel drops it when this
// process dies, however it dies. No wrapper process stands between systemd's signals and the sweep,
// and an empty or garbled lock file means nothing.
import { closeSync, openSync } from "node:fs";
import { spawnSync } from "node:child_process";

/** Exit code when another sweep holds the lock (EX_TEMPFAIL). */
export const LOCK_BUSY = 75;

export type Lock = { readonly held: true; readonly fd: number } | { readonly held: false };

export const acquireLock = (lockPath: string): Lock => {
  const fd = openSync(lockPath, "a");
  const result = spawnSync("flock", ["--nonblock", "--conflict-exit-code", String(LOCK_BUSY), "3"], { stdio: ["ignore", "ignore", "inherit", fd] });
  if (result.status === 0) {
    return { fd, held: true };
  }
  closeSync(fd);
  if (result.status === LOCK_BUSY) {
    return { held: false };
  }
  throw new Error(`flock failed on ${lockPath}: ${result.error?.message ?? `exit ${String(result.status)}`}`);
};

export const releaseLock = (lock: Lock) => {
  if (lock.held) {
    closeSync(lock.fd);
  }
};
