// Write the digest page to the Brain paper and prove it is live. Shared by the sweep and the
// `upstream-watch` CLI (a `took` record re-renders the page, not only the daily sweep).
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import nodePath from "node:path";

import { PAGE_MARKER, renderPage } from "./page.ts";
import type { RepoEntry, SweepEntry } from "./page.ts";
import type { State } from "./settle.ts";
import type { Takes } from "./takes.ts";

export const WIKI = process.env.WIKI_DIR ?? nodePath.join(homedir(), "Code", "joelhooks", "joelclaw-wiki");
export const PAGE_PATH = "upstream";
export const PAGE_URL = `https://brain.joelclaw.com/${PAGE_PATH}/`;
/** Where the written page is checked. Tests point this at a local server over WIKI_DIR. */
const VERIFY_URL = process.env.UPSTREAM_WATCH_VERIFY_URL ?? PAGE_URL;

export const writeAtomic = (path: string, text: string) => {
  mkdirSync(nodePath.dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, text);
  renameSync(`${path}.tmp`, path);
};

// Digest entries written by 1cd4ea6 carry `mailed` instead of `note`.
export const normalizeDigest = (raw: unknown): SweepEntry[] =>
  (Array.isArray(raw) ? (raw as SweepEntry[]) : []).map((s) => ({
    ...s,
    repos: s.repos.map((r) => {
      const legacy = (r as RepoEntry & { mailed?: string }).mailed;
      const note: RepoEntry["note"] = r.note ?? (legacy === "woke" ? "wake" : legacy === "held" ? "held" : legacy === "quiet" ? "quiet" : "none");
      return { ...r, note };
    }),
  }));

export const renderFrom = (input: { state: State; digest: readonly SweepEntry[]; takes: Takes; sources: readonly string[]; checkedId: string }) =>
  renderPage({
    checkedAt: input.state.lastChecked?.at ?? new Date().toISOString(),
    checkedId: input.checkedId,
    reposChecked: input.state.lastChecked?.repos ?? 0,
    sources: input.sources,
    sweeps: [...input.state.unpublished.toReversed(), ...input.digest].slice(0, 90),
    takes: input.takes.items,
  });

/** Refuse to overwrite a page we didn't write. */
const ownsPage = (path: string) => {
  if (!existsSync(path)) {
    return true;
  }
  const html = readFileSync(path, "utf-8");
  return html.includes(PAGE_MARKER) || html.includes("<title>Upstream watch</title>");
};

export type Published = "ok" | "unverified" | "not-ours";

export const publish = async (html: string, checkedId: string, log: (...parts: unknown[]) => void): Promise<Published> => {
  const targets = ["static", "build"].map((root) => nodePath.join(WIKI, root, PAGE_PATH));
  if (!targets.every((dir) => ownsPage(nodePath.join(dir, "index.html")))) {
    return "not-ours";
  }
  const exclude = nodePath.join(WIKI, ".git", "info", "exclude");
  if (existsSync(nodePath.dirname(exclude))) {
    const current = existsSync(exclude) ? readFileSync(exclude, "utf-8") : "";
    if (!current.split("\n").includes(`/static/${PAGE_PATH}/`)) {
      appendFileSync(exclude, `${current === "" || current.endsWith("\n") ? "" : "\n"}# upstream-watch digest, rebuilt by peons/upstream-watch; never commit\n/static/${PAGE_PATH}/\n`);
    }
  }
  for (const dir of targets) {
    writeAtomic(nodePath.join(dir, "index.html"), html);
    writeAtomic(nodePath.join(dir, "version.json"), `${JSON.stringify({ builtAt: new Date().toISOString(), checked: checkedId })}\n`);
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await fetch(`${VERIFY_URL}?v=${encodeURIComponent(checkedId)}`, { cache: "no-store", signal: AbortSignal.timeout(20_000) });
      const text = await res.text();
      if (res.status === 200 && text.includes(`data-checked="${checkedId}"`)) {
        return "ok";
      }
      log("publish: verify attempt", attempt + 1, "got HTTP", res.status);
    } catch (error) {
      log("publish: verify attempt", attempt + 1, "failed", String(error));
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 5000);
    });
  }
  return "unverified";
};
