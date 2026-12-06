// One writer at a time, locked on a file descriptor this process owns.
//
// Node has no flock(2), so we open the lock file ourselves and hand that descriptor to flock(1) as
// fd 3. flock(2) locks the open file description, which this process shares with the child; when
// flock(1) exits the lock stays held through our descriptor, and the kernel drops it when this
// process dies, however it dies. No wrapper process stands between systemd's signals and the sweep.
//
// Mixed versions. The sweep in 1cd4ea6 used a pid file, `sweep.lock`: it reads the file as a pid and
// stands down if that pid is alive. An empty file reads as pid 0, and kill(0, 0) always succeeds, so
// an empty `sweep.lock` silenced that sweep for good (0af842e's flock on that path left exactly that).
// So the flock lives on its own path, `sweep.flock`, and this module never creates `sweep.lock`. It
// still respects a live 1cd4ea6 sweep: a `sweep.lock` naming a running `sweep.ts` process counts as
// busy. An empty or garbled `sweep.lock` is the 0af842e leftover, and is removed.
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import nodePath from "node:path";

/** Exit code when another writer holds the lock (EX_TEMPFAIL). */
export const LOCK_BUSY = 75;

/** The flock file and the 1cd4ea6 pid file, both in the state dir. */
export const lockPaths = (stateDir: string) => ({ flock: nodePath.join(stateDir, "sweep.flock"), legacy: nodePath.join(stateDir, "sweep.lock") });

export type Lock = { readonly held: true; readonly fd: number } | { readonly held: false; readonly by: "flock" | "legacy-sweep" };

/**
 * Is a 1cd4ea6 sweep running? Its pid file names a live process whose command line runs sweep.ts.
 * The old sweep deletes its pid file when it finishes, so the file can vanish between any two reads
 * here: a missing file at any point means it isn't running.
 */
export const legacySweepRunning = (legacyPath: string): boolean => {
  let text: string;
  let size: number;
  try {
    text = readFileSync(legacyPath, "utf-8").trim();
    ({ size } = statSync(legacyPath));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
  const pid = /^\d+$/u.test(text) ? Number(text) : 0;
  if (pid <= 0 || pid === process.pid) {
    // Empty or garbled: the 0af842e leftover that silences 1cd4ea6. Clear only that leftover (zero
    // bytes or not a pid), never a pid file a live old sweep might be writing.
    if (size === 0 || pid === 0) {
      rmSync(legacyPath, { force: true });
    }
    return false;
  }
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf-8").includes("sweep.ts");
  } catch {
    return false;
  }
};

/** Take the lock. `waitSeconds` > 0 waits that long for the holder to finish. */
export const acquireLock = (stateDir: string, waitSeconds = 0): Lock => {
  mkdirSync(stateDir, { recursive: true });
  const { flock, legacy } = lockPaths(stateDir);
  const fd = openSync(flock, "a");
  try {
    const wait = waitSeconds > 0 ? ["--wait", String(waitSeconds)] : ["--nonblock"];
    const result = spawnSync("flock", [...wait, "--conflict-exit-code", String(LOCK_BUSY), "3"], { stdio: ["ignore", "ignore", "inherit", fd] });
    if (result.status === LOCK_BUSY) {
      closeSync(fd);
      return { by: "flock", held: false };
    }
    if (result.status !== 0) {
      throw new Error(`flock failed on ${flock}: ${result.error?.message ?? `exit ${String(result.status)}`}`);
    }
    if (legacySweepRunning(legacy)) {
      closeSync(fd);
      return { by: "legacy-sweep", held: false };
    }
    return { fd, held: true };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
};

export const releaseLock = (lock: Lock) => {
  if (lock.held) {
    closeSync(lock.fd);
  }
};
