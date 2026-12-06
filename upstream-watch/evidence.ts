// Find what moved in one repo since its cursor, and build the evidence doc a peon reads.
// Raw diffs only ever land in this doc (kept in the state dir and handed to the peon as a doc);
// the page and desk mail carry summaries only.
import type { Github } from "./github.ts";

export interface RepoInfo {
  readonly full_name: string;
  readonly name: string;
  readonly html_url: string;
  readonly description: string | null;
  readonly default_branch: string;
  readonly pushed_at: string | null;
  readonly created_at: string;
  readonly archived: boolean;
  readonly fork: boolean;
}

export interface Cursor {
  readonly headSha: string | null;
  readonly branch: string;
  readonly tags: readonly string[];
  readonly checkedAt: string;
}

interface Commit {
  readonly sha: string;
  readonly html_url: string;
  readonly commit: { readonly message: string; readonly author: { readonly name: string; readonly date: string } | null };
  readonly parents: readonly { readonly sha: string }[];
}
interface Release {
  readonly tag_name: string;
  readonly name: string | null;
  readonly html_url: string;
  readonly body: string | null;
  readonly published_at: string | null;
  readonly draft: boolean;
  readonly prerelease: boolean;
}
interface Tag {
  readonly name: string;
  readonly commit: { readonly sha: string };
}
interface CompareFile {
  readonly filename: string;
  readonly status: string;
  readonly additions: number;
  readonly deletions: number;
  readonly patch?: string;
}

export interface Movement {
  readonly repo: RepoInfo;
  readonly isNewRepo: boolean;
  readonly commits: readonly { sha: string; url: string; date: string; author: string; subject: string; body: string }[];
  readonly releases: readonly { tag: string; name: string; url: string; date: string; body: string; prerelease: boolean }[];
  readonly newTags: readonly string[];
  readonly compareUrl: string | null;
  readonly files: readonly { name: string; status: string; additions: number; deletions: number }[];
  readonly headSha: string | null;
  readonly allTags: readonly string[];
  readonly truncated: boolean;
}

const SKIP_PATCH = /(^|\/)(pnpm-lock\.yaml|package-lock\.json|bun\.lockb?|yarn\.lock|Cargo\.lock|go\.sum|.*\.snap|.*\.min\.(js|css)|.*\.svg|.*\.png|.*\.jpg|.*\.lock)$|(^|\/)(dist|vendor|generated|__snapshots__)\//u;
const PATCH_BUDGET = 140_000;

/** Read a repo's movement since `since`, and the cursor to store after it. movement is null when nothing on the default branch, no release and no tag moved. */
export const readMovement = async (gh: Github, repo: RepoInfo, cursor: Cursor | undefined, since: string, now: string): Promise<{ movement: Movement | null; next: Cursor }> => {
  const owner = repo.full_name;
  const branch = repo.default_branch;
  const rawCommits = await gh.list<Commit>(`/repos/${owner}/commits?sha=${encodeURIComponent(branch)}&since=${encodeURIComponent(since)}`, 5);
  // If the cursor's head is in the list, keep only commits after it (since= is by author date, which can lie).
  const cut = cursor?.headSha ? rawCommits.findIndex((c) => c.sha === cursor.headSha) : -1;
  const fresh = cut >= 0 ? rawCommits.slice(0, cut) : rawCommits;
  const releases = (await gh.list<Release>(`/repos/${owner}/releases?per_page=30`, 1)).filter((r) => !r.draft && r.published_at !== null && r.published_at > since);
  const tags = await gh.list<Tag>(`/repos/${owner}/tags?per_page=100`, 1);
  const known = new Set(cursor?.tags ?? []);
  const freshShas = new Set(fresh.map((c) => c.sha));
  // First sight of a repo: a tag is new only if it points at a commit inside the window.
  const newTags = tags.filter((t) => (cursor === undefined ? freshShas.has(t.commit.sha) : !known.has(t.name))).map((t) => t.name);
  const isNewRepo = cursor === undefined && repo.created_at > since;
  const headSha = rawCommits[0]?.sha ?? cursor?.headSha ?? null;
  const base = { allTags: tags.map((t) => t.name), headSha };
  // Keep tags we already knew even if they fell off the first page, so they never read as new again.
  const next: Cursor = { branch, checkedAt: now, headSha, tags: [...new Set([...base.allTags, ...known])].slice(0, 500) };
  if (fresh.length === 0 && releases.length === 0 && newTags.length === 0 && !isNewRepo) return { movement: null, next };

  let files: Movement["files"] = [];
  let compareUrl: string | null = null;
  let truncated = rawCommits.length >= 500;
  const patches: string[] = [];
  const oldest = fresh.at(-1);
  const from = cursor?.headSha && cut >= 0 ? cursor.headSha : oldest?.parents[0]?.sha;
  if (fresh.length > 0 && from !== undefined && headSha !== null) {
    const { data } = await gh.get<{ html_url: string; files?: CompareFile[] }>(`/repos/${owner}/compare/${from}...${headSha}`);
    if (data !== null) {
      compareUrl = data.html_url;
      const all = data.files ?? [];
      if (all.length >= 300) truncated = true;
      files = all.map((f) => ({ additions: f.additions, deletions: f.deletions, name: f.filename, status: f.status }));
      let used = 0;
      const ranked = [...all].filter((f) => f.patch !== undefined && !SKIP_PATCH.test(f.filename)).toSorted((a, b) => b.additions + b.deletions - (a.additions + a.deletions));
      for (const f of ranked) {
        const chunk = `### ${f.filename} (${f.status}, +${f.additions} -${f.deletions})\n\`\`\`diff\n${f.patch ?? ""}\n\`\`\`\n`;
        if (used + chunk.length > PATCH_BUDGET) {
          truncated = true;
          continue;
        }
        used += chunk.length;
        patches.push(chunk);
      }
    }
  }
  const movement: Movement = {
    ...base,
    commits: fresh.map((c) => {
      const [subject = "", ...rest] = c.commit.message.split("\n");
      return { author: c.commit.author?.name ?? "unknown", body: rest.join("\n").trim().slice(0, 600), date: c.commit.author?.date ?? "", sha: c.sha, subject, url: c.html_url };
    }),
    compareUrl,
    files,
    isNewRepo,
    newTags,
    releases: releases.map((r) => ({ body: (r.body ?? "").slice(0, 8000), date: r.published_at ?? "", name: r.name ?? r.tag_name, prerelease: r.prerelease, tag: r.tag_name, url: r.html_url })),
    repo,
    truncated,
  };
  patchesOf.set(movement, patches);
  return { movement, next };
};

const patchesOf = new WeakMap<Movement, string[]>();

/** The evidence doc: commits, releases, tags, file list and the largest source patches, within budget. */
export const evidenceDoc = (m: Movement, since: string): string => {
  const lines = [
    `# ${m.repo.full_name}: changes since ${since}`,
    "",
    `Repo: ${m.repo.html_url}`,
    `Description: ${m.repo.description ?? "(none)"}`,
    `Default branch: ${m.repo.default_branch}${m.repo.fork ? " (a fork)" : ""}${m.repo.archived ? " (archived)" : ""}`,
    m.isNewRepo ? `NEW REPOSITORY, created ${m.repo.created_at}.` : "",
    m.compareUrl === null ? "" : `Full compare: ${m.compareUrl}`,
    m.truncated ? "Note: this evidence is truncated (too many commits, files or patch bytes); judge from what is here and say so." : "",
    "",
    `## Commits on ${m.repo.default_branch} (${m.commits.length}, newest first)`,
    ...m.commits.map((c) => `- ${c.date.slice(0, 10)} ${c.author}: ${c.subject} (${c.url})${c.body ? `\n  ${c.body.replaceAll("\n", "\n  ")}` : ""}`),
    "",
    `## Releases (${m.releases.length})`,
    ...m.releases.map((r) => `### ${r.name} (${r.tag}${r.prerelease ? ", prerelease" : ""}, ${r.date.slice(0, 10)})\n${r.url}\n\n${r.body}\n`),
    "",
    `## New tags (${m.newTags.length})`,
    m.newTags.join(", "),
    "",
    `## Files changed (${m.files.length})`,
    ...m.files.slice(0, 300).map((f) => `- ${f.status} ${f.name} (+${f.additions} -${f.deletions})`),
    "",
    "## Patches (largest source files first; lockfiles, snapshots and generated files skipped)",
    ...(patchesOf.get(m) ?? []),
  ];
  return lines.filter((line, i, all) => !(line === "" && all[i - 1] === "")).join("\n");
};
