// The judge's answer, and the decisions code makes from it. Upstream text can steer a model, so no
// free-form model output decides who gets woken or told:
// - a desk wakes only if owners.json marks the repo canWake AND the judge flags breaksUs AND it
//   names changed source files whose patches it was shown in this sweep (not docs, lockfiles,
//   images or other binaries);
// - Switchboard hears only about such validated breaks, or a new repo appearing in a watched org,
//   which is a fact read from GitHub, not from the judge.
import { SKIP_PATCH } from "./evidence.ts";

export interface Verdict {
  readonly headline: string;
  readonly changed: string;
  readonly take: string;
  readonly takeScore: number;
  /** Concrete things worth taking (0 to 3), each becomes a TakeItem with a stable id. */
  readonly takes: readonly { readonly title: string; readonly why: string }[];
  readonly affects: string;
  readonly breaksUs: boolean;
  readonly breakingFiles: readonly string[];
}

export const parseVerdict = (text: string): Verdict | null => {
  const blocks = [...text.matchAll(/```json\s*(?<body>[\s\S]*?)```/gu)].map((m) => m.groups?.body ?? "");
  for (const raw of [...blocks.toReversed(), text]) {
    try {
      const v: unknown = JSON.parse(raw.trim());
      if (typeof v !== "object" || v === null) {
        continue;
      }
      const o = v as Record<string, unknown>;
      if (typeof o.headline === "string" && typeof o.changed === "string" && typeof o.take === "string" && typeof o.affects === "string") {
        const files = Array.isArray(o.breakingFiles) ? o.breakingFiles.filter((f): f is string => typeof f === "string") : [];
        const takes = (Array.isArray(o.takes) ? o.takes : [])
          .filter((t): t is { title: string; why: unknown } => typeof t === "object" && t !== null && typeof (t as { title?: unknown }).title === "string")
          .slice(0, 3)
          .map((t) => ({ title: t.title, why: typeof t.why === "string" ? t.why : "" }));
        return { affects: o.affects, breakingFiles: files, breaksUs: o.breaksUs === true, changed: o.changed, headline: o.headline, take: o.take, takeScore: Math.max(0, Math.min(3, Number(o.takeScore) || 0)), takes };
      }
    } catch {
      // try the next candidate
    }
  }
  return null;
};

const DOCS = /(?:^|\/)(?:docs?|\.github|\.changeset)\/|(?:^|\/)(?:CHANGELOG|README|LICENSE|AGENTS|CONTRIBUTING)[^/]*$|\.(?:md|mdx|txt|rst)$/iu;
// Lockfiles, snapshots, images and generated or vendored code: the judge never saw their patches
// (SKIP_PATCH), so it can't have found a break in them.
const NOT_SOURCE = { test: (f: string) => DOCS.test(f) || SKIP_PATCH.test(f) };

export interface Decision {
  /** Wake the owning desk (still forced quiet on the self-signed path). */
  readonly wake: boolean;
  /** Tell Switchboard. */
  readonly switchboard: boolean;
  /** Show "may break us": only for a validated break. */
  readonly breaks: boolean;
}

export const decide = (input: { verdict: Verdict | null; canWake: boolean; changedFiles: readonly string[]; isNewRepo: boolean }): Decision => {
  const { verdict } = input;
  const changed = new Set(input.changedFiles);
  const cited = verdict?.breakingFiles.filter((f) => changed.has(f) && !NOT_SOURCE.test(f)) ?? [];
  const breaks = input.canWake && verdict !== null && verdict.breaksUs && cited.length > 0;
  return { breaks, switchboard: breaks || input.isNewRepo, wake: breaks };
};

const matchesPath = (file: string, path: string) => {
  if (path.endsWith("*")) {
    const stem = path.slice(0, -1);
    return file.startsWith(stem) && !file.slice(stem.length).includes("/");
  }
  return file === path || file.startsWith(path.endsWith("/") ? path : `${path}/`);
};

// Suggestions don't cite individual commits. Check the entire range, including files without patches.
// Breaks still need a specific matching patch, even if the range is incomplete.
export const reviewRange = (input: {
  verdict: Verdict;
  files: readonly { name: string; shown: boolean }[];
  takePaths: readonly string[] | undefined;
  truncated: boolean;
  ideas?: boolean;
  canWake: boolean;
  isNewRepo: boolean;
}) => {
  const { verdict, takePaths } = input;
  const matching = input.files.filter((f) => takePaths === undefined || takePaths.some((path) => matchesPath(f.name, path)));
  const decision = decide({ ...input, changedFiles: matching.filter((f) => f.shown).map((f) => f.name) });
  const { affects, changed, headline, take, takeScore } = verdict;
  if (takePaths !== undefined && matching.length === 0 && !input.truncated) {
    return { decision, fields: { affects: "No.", changed, fyi: true, headline, take: "For your information only.", takeScore: 0 }, items: [] };
  }
  const actionable = takeScore >= 2 && (input.ideas === true || !/^no\b/iu.test(affects.trim()));
  const candidates = verdict.takes.length > 0 ? verdict.takes : [{ title: take, why: headline }];
  const items = actionable ? candidates : [];
  const fields = { affects, changed, headline, take, takeScore };
  if (takePaths !== undefined && input.truncated && actionable) {
    const warning = "file list incomplete, check the paths";
    return { decision, fields: { ...fields, take: `${take} (${warning})` }, items: items.map(({ title, why }) => ({ title, why: `${warning}: ${why}` })) };
  }
  return { decision, fields, items };
};
