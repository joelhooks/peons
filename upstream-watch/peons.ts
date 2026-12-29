// A headless peons client: the same makeTools the Pi extension registers, driven from a script so the
// sweep can run peons on Mischief with no Pi session alive. It signs as the desk named by PEONS_DESK
// (the timer sets peons/desk), leasing that desk's Rat King identity from agent-secrets by fleet
// convention, and reads the Mischief host from ~/.config/peons/config.json or MISCHIEF_HOST.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";

import { Effect, Exit } from "effect";

import { loadCatalog } from "../extensions/pi/catalog.ts";
import { leasedSigner, liveEnv, liveRunHost } from "../extensions/pi/live-host.ts";
import { makeTools } from "../extensions/pi/tools.ts";
import type { Files, ToolOutput } from "../extensions/pi/tools.ts";
import { Prompt, prompt } from "../src/compile.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const files: Files = {
  read: (path) =>
    Effect.tryPromise({
      catch: () => prompt({ accepted: "a readable path", debug: "upstream-watch/peons.ts", did: `read ${path}`, fix: "check the path", tag: "FileUnreadable", why: "the file system refused it" }),
      try: async (): Promise<Uint8Array | null> => {
        try {
          return await readFile(path);
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") {
            return null;
          }
          throw error;
        }
      },
    }),
  write: (path, text) =>
    Effect.tryPromise({
      catch: () => prompt({ accepted: "a new path", debug: "upstream-watch/peons.ts", did: `wrote ${path}`, fix: "move the old file aside", tag: "FileUnwritable", why: "the file system refused it" }),
      try: async () => {
        await mkdir(nodePath.dirname(path), { recursive: true });
        await writeFile(path, text, { flag: "wx" });
      },
    }),
};

export const watchModel = (value?: string): "opus" | "sol" => {
  if (value === undefined || value === "opus") {return "opus";}
  if (value === "sol") {return value;}
  throw new Error("Invalid UPSTREAM_WATCH_MODEL: set opus or sol, or unset it for Opus 5.6.");
};

export interface Peons {
  run: (job: { runId: string; brief: string; docs: Record<string, string>; model: "sol" | "opus" }) => Promise<ToolOutput>;
  status: (runId: string) => Promise<ToolOutput>;
  read: (runId: string) => Promise<ToolOutput>;
}

export const connectPeons = async (cwd: string): Promise<Peons> => {
  const configPath = nodePath.join(homedir(), ".config", "peons", "config.json");
  let mischiefHost: string | undefined;
  try {
    mischiefHost = (JSON.parse(await readFile(configPath, "utf-8")) as { mischiefHost?: string }).mischiefHost;
  } catch {
    mischiefHost = undefined;
  }
  const env = liveEnv(process.env, "upstream-watch", mischiefHost === undefined ? {} : { mischiefHost });
  if (env instanceof Prompt) {
    throw new Error(env.message);
  }
  const desk = process.env.PEONS_DESK;
  if (desk === undefined || desk === "") {
    throw new Error("PEONS_DESK is not set; the timer sets it to peons/desk");
  }
  const catalog = await Effect.runPromise(loadCatalog(ROOT));
  const host = liveRunHost({ audience: env.audience, endpoint: env.endpoint, fetch, signer: leasedSigner(env.secretName) });
  const tools = makeTools({ catalog, cwd, desk: Effect.succeed(desk), files, host: Effect.succeed(host) });
  // finish() inside makeTools already turns refusals and host failures into outputs; only defects reach here.
  const call = async (effect: Effect.Effect<ToolOutput>, name: string): Promise<ToolOutput> => {
    const exit = await Effect.runPromiseExit(effect);
    return Exit.isSuccess(exit) ? exit.value : { data: { tag: "PeonsDefect" }, isError: true, text: `PeonsDefect in ${name}` };
  };
  return {
    read: async (runId) => await call(tools.peon_read({ runId }), "peon_read"),
    run: async (job) => await call(tools.peon_run({ brief: job.brief, docs: job.docs, model: job.model, runId: job.runId, workType: "research" }), "peon_run"),
    status: async (runId) => await call(tools.peon_status({ runId }), "peon_status"),
  };
};
