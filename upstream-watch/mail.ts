// Rat King delivery for the sweep. Pure planning plus one injectable runner, so the rules are tested:
// - every value goes in `--flag=value` form, so model text starting with "-" can never read as a flag;
// - Rat King refuses self-mail, so notes for the signing desk itself go out under SELF_AS, and that
//   path is always quiet (rats-nest checks that SELF_AS mail never wakes);
// - an unset or keyless signer is a config error (exit 78, no restart); anything else is transient.
import { execFile } from "node:child_process";

import type { RepoEntry } from "./page.ts";
import type { TakeItem } from "./takes.ts";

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
export const planSend = (input: { to: string; desk: string; selfAs: string; summary: string; body: string; wake: boolean }): Planned => {
  if (input.to !== input.desk) {
    return { ok: true, send: { as: input.desk, body: input.body, quiet: !input.wake, summary: input.summary, to: input.to } };
  }
  if (input.selfAs === "" || input.selfAs === input.desk) {
    return { kind: "config", ok: false, why: `the note is for ${input.desk} itself, Rat King refuses self-mail, and UPSTREAM_WATCH_SELF_AS is unset` };
  }
  if (!RATKING_NAME.test(input.selfAs)) {
    return { kind: "config", ok: false, why: `UPSTREAM_WATCH_SELF_AS (${JSON.stringify(input.selfAs.slice(0, 80))}) is not a Rat King name like peons/upstream-watch` };
  }
  // The self-signed path never wakes.
  return { ok: true, send: { as: input.selfAs, body: input.body, quiet: true, summary: input.summary, to: input.to } };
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
