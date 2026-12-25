// Rat King delivery for the sweep. Pure planning plus one injectable runner, so the rules are tested:
// - every value goes in `--flag=value` form, so model text starting with "-" can never read as a flag;
// - Rat King refuses self-mail, so the signing desk reads its own notes in the digest;
// - an unset or keyless signer is a config error (exit 78, no restart); anything else is transient.
import { execFile } from "node:child_process";
import { hostname } from "node:os";

import type { ExitName } from "./exits.ts";
import type { PendingItem, State } from "./settle.ts";
import type { RepoEntry } from "./page.ts";
import type { TakeItem, Takes } from "./takes.ts";

export const mailBody = (entries: readonly { entry: RepoEntry; items: readonly TakeItem[] }[], digest: string, host: string) => {
  const anyItems = entries.some((e) => e.items.length > 0);
  return [
    anyItems
      ? "Upstream watch: what moved upstream in repos you own. Items marked TAKE are worth taking: you're expected to take them (or decline with a reason) and report back. The rest is for your information."
      : "Upstream watch: what moved upstream in repos you own. For your information; nothing here is marked worth taking.",
    "",
    ...entries.flatMap(({ entry: e, items }) => e.fyi === true ? [`For your information: ${e.repo}: ${e.headline.replaceAll(/\s+/gu, " ")} (${e.compareUrl ?? e.url})`] : [
      `## ${e.repo}${e.breaksUs ? " (may break what you run)" : ""}`,
      `What changed: ${e.changed}`,
      `Worth taking: ${e.take}`,
      `Affects us: ${e.affects}`,
      ...items.map((i) => `TAKE ${i.id}: ${i.title}. Why: ${i.why}`),
      `Links: ${[e.compareUrl, ...e.releaseUrls.map((r) => r.url)].filter((x) => x !== null).join(" ") || e.url}`,
      "",
    ]),
    ...(anyItems
      ? [
          `Report back for each TAKE item, on ${host}:`,
          "  upstream-watch took <owner/repo> <id> --status in-progress|taken|declined [--link https://<where to load it>] [--note \"…\"] --by <your desk>",
          `Off ${host}, mail peons/desk the same fields and it records them. A link should load the result: a build, an update, a new tool.`,
          "",
        ]
      : []),
    `Digest: ${digest}`,
  ].join("\n");
};

export interface Send {
  readonly as: string;
  readonly to: string;
  readonly summary: string;
  readonly body: string;
  readonly quiet: boolean;
}

export type Planned = { readonly ok: true; readonly send: Send } | { readonly ok: false; readonly kind: "config"; readonly why: string };

/** A Rat King name: lowercase segments joined by at most one slash. */
export const RATKING_NAME = /^[a-z0-9][a-z0-9._-]{0,63}(?:\/[a-z0-9][a-z0-9._-]{0,63})?$/u;

/** Who signs a note to `to`, and whether it may wake. */
export const planSend = (input: { to: string; desk: string; summary: string; body: string; wake: boolean }): Planned => {
  if (input.to === input.desk) {
    return { kind: "config", ok: false, why: `Rat King refuses self-mail to ${input.desk}; check the sweep's routing` };
  }
  return { ok: true, send: { as: input.desk, body: input.body, quiet: !input.wake, summary: input.summary, to: input.to } };
};

export const sendArgv = (s: Send): string[] => ["send", `--as=${s.as}`, `--to=${s.to}`, `--summary=${s.summary}`, `--body=${s.body}`, ...(s.quiet ? ["--quiet"] : [])];

export type Runner = (argv: readonly string[]) => Promise<{ readonly code: number; readonly out: string }>;

export const ratkingRunner: Runner = async (argv) =>
  await new Promise((resolve) => {
    execFile("ratking", [...argv], { maxBuffer: 1024 * 1024, timeout: 120_000 }, (failed, stdout, stderr) => {
      resolve({ code: failed === null ? 0 : typeof failed.code === "number" ? failed.code : 1, out: `${stderr}${stdout}` });
    });
  });

// Refusals that mean the signer itself is wrong; retrying will not help.
export const CONFIG_REFUSALS = /^(?:NoIdentity|UnknownName|NotConfigured|NameRetired|Retired|IdentityUnavailable|Usage|InvalidNames?|Unauthorized|Expired|Self)\b/u;

export type Delivered = { readonly ok: true; readonly detail: string } | { readonly ok: false; readonly kind: "config" | "transient"; readonly detail: string };

export const deliver = async (run: Runner, planned: Planned): Promise<Delivered> => {
  if (!planned.ok) {
    return { detail: `NOT SENT: ${planned.why}`, kind: "config", ok: false };
  }
  const { code, out } = await run(sendArgv(planned.send));
  if (code === 0) {
    return { detail: `sent as ${planned.send.as}${planned.send.quiet ? "" : ", waking"}`, ok: true };
  }
  const first = out.trim().split("\n")[0] ?? "";
  return { detail: `NOT SENT as ${planned.send.as}: ${first}`, kind: CONFIG_REFUSALS.test(first) ? "config" : "transient", ok: false };
};

const names = (entries: readonly RepoEntry[]) => {
  const short = entries.map((e) => e.repo.split("/")[1] ?? e.repo);
  return `${short.slice(0, 3).join(", ")}${short.length > 3 ? ` and ${short.length - 3} more` : ""}`;
};

/** After verified publication, settle local notes and try each outstanding delivery independently. */
export const deliverQueued = async ({ state, takes, signer, switchboard, pageUrl, run, log, save }: {
  state: State;
  takes: Takes;
  signer: string;
  switchboard: string;
  pageUrl: string;
  run: Runner;
  log: (line: string) => void;
  save: () => void;
}) => {
  const outcomes = new Set<ExitName>();
  const mailLog: { to: string; repos: string[]; result: string }[] = [];
  const todo = state.pending.filter((p): p is PendingItem & { entry: RepoEntry } => p.entry !== null && p.mail === "todo");
  const byDesk = new Map<string, typeof todo>();
  let localCount = 0;
  for (const p of todo) {
    const desk = p.entry.routedTo ?? "";
    if (desk === signer) {
      // The signing desk reads the digest and takes directly. Leave Switchboard's step alone.
      p.mail = "done";
      localCount++;
      continue;
    }
    byDesk.set(desk, [...(byDesk.get(desk) ?? []), p]);
  }
  log(`listed ${localCount} notes for ${signer} instead of mailing them`);
  for (const [desk, items] of byDesk) {
    const entries = items.map((p) => p.entry);
    // A repo that moved twice before delivery has two queued entries; list its TAKE items once.
    const listed = new Set<string>();
    const withItems = items.map((p) => ({
      entry: p.entry,
      items: takes.items.filter((i) => {
        const fits = p.entry.fyi !== true && i.repo === p.repo && i.sweepId === p.sweepId && !listed.has(i.id);
        if (fits) {
          listed.add(i.id);
        }
        return fits;
      }),
    }));
    const wake = entries.some((e) => e.note === "wake");
    const quietSummary = entries.every((e) => e.fyi === true) ? `For your information: ${names(entries)} moved` : `Upstream: ${names(entries)} moved; notes on what to take`;
    const summary = wake ? `Upstream change in ${names(entries.filter((e) => e.note === "wake"))} may break what you run` : quietSummary;
    const sent = await deliver(run, planSend({ body: mailBody(withItems, `${pageUrl}#sweep-${items.at(-1)?.sweepId ?? ""}`, hostname()), desk: signer, summary, to: desk, wake }));
    if (sent.ok) {
      for (const p of items) {
        p.mail = "done";
      }
    } else {
      outcomes.add(sent.kind === "config" ? "config" : "mail-queued");
    }
    mailLog.push({ repos: entries.map((e) => e.repo), result: sent.detail, to: desk });
    log(`mail ${desk}: ${sent.detail}`);
    save();
  }
  const forSwitchboard = state.pending.filter((p): p is PendingItem & { entry: RepoEntry } => p.entry !== null && p.switchboard === "todo");
  if (forSwitchboard.length > 0) {
    const entries = forSwitchboard.map((p) => p.entry);
    const lines = entries.map((e) => `- ${e.repo}: ${e.isNewRepo ? "new repository" : "a change that may break something we run"}. ${e.headline} ${e.compareUrl ?? e.url}`);
    const body = [`The upstream sweep found ${entries.length} item(s) that may interest Joel: new repos in watched orgs, or validated breaks in repos we run. Your call whether to pass them on.`, "", ...lines, "", `Digest: ${pageUrl}`].join("\n");
    const sent = await deliver(run, planSend({ body, desk: signer, summary: `Upstream: ${entries.length} item${entries.length === 1 ? "" : "s"} Joel may want to hear about`, to: switchboard, wake: false }));
    if (sent.ok) {
      for (const p of forSwitchboard) {
        p.switchboard = "done";
      }
    } else {
      outcomes.add(sent.kind === "config" ? "config" : "mail-queued");
    }
    mailLog.push({ repos: entries.map((e) => e.repo), result: sent.detail, to: switchboard });
    log(`mail ${switchboard}: ${sent.detail}`);
  }
  return { mailLog, outcomes };
};
