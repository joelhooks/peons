// Render the digest page: every sweep, newest on top, one short paragraph per repo that moved.
// Summaries only: no raw diffs, no tokens, no machine topology. The page states intent ("note for
// desk X"), never delivery; delivery lives in each sweep's receipt. Worth-taking items (takes.ts)
// show their status, who took them, when, and a link to load the result.
import { checkLink } from "./takes.ts";
import type { TakeItem } from "./takes.ts";

export interface RepoEntry {
  readonly repo: string;
  readonly url: string;
  readonly compareUrl: string | null;
  readonly releaseUrls: readonly { name: string; url: string }[];
  readonly commits: number;
  readonly headline: string;
  readonly changed: string;
  readonly take: string;
  readonly takeScore: number;
  readonly fyi?: boolean;
  readonly affects: string;
  /** A validated break (verdict.ts), not the judge's say-so. */
  readonly breaksUs: boolean;
  readonly routedTo: string | null;
  /** What the owning desk gets: a waking note, a quiet note, nothing (held: told by hand; none: no desk or not judged). */
  readonly note: "wake" | "quiet" | "held" | "none";
  readonly judged: "peon" | "fallback";
  readonly isNewRepo: boolean;
  /** Set when judging failed: "try 2 of 3", or "stuck since <date>; moved on unjudged". */
  readonly stuck?: string;
}

export interface Unreadable {
  readonly repo: string;
  readonly since: string;
  readonly count: number;
  readonly why: string;
}

export interface SweepEntry {
  readonly id: string;
  readonly at: string;
  readonly window: string;
  readonly reposChecked: number;
  readonly repos: readonly RepoEntry[];
  readonly unreadable?: readonly Unreadable[];
  readonly note?: string;
}

export const PAGE_MARKER = "data-upstream-watch";

const esc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

export const pacific = (iso: string) =>
  new Date(iso).toLocaleString("en-US", { day: "numeric", hour: "numeric", minute: "2-digit", month: "short", timeZone: "America/Los_Angeles", timeZoneName: "short", weekday: "short" });

const STATUS_LABEL = { declined: "declined", "in-progress": "in progress", open: "open", taken: "taken" } as const;

const itemLine = (i: TakeItem) => {
  const who = i.by === undefined || i.at === undefined || i.status === "open" ? "" : ` by ${esc(i.by)}, ${esc(pacific(i.at))}`;
  // takes.ts checks links when written; check again here, since takes.json is a file anyone can edit.
  const load = i.link === undefined || checkLink(i.link) !== null ? "" : ` · <a href="${esc(i.link)}">load it</a>`;
  const note = i.note === undefined ? "" : ` <span class="dim">(${esc(i.note)})</span>`;
  return `<li data-take="${esc(i.id)}"><span class="b st-${esc(i.status)}">${STATUS_LABEL[i.status]}</span> <code>${esc(i.id)}</code> ${esc(i.title)}${who}${load}${note}</li>`;
};

const itemsBlock = (items: readonly TakeItem[]) => (items.length === 0 ? "" : `<ul class="takes">${items.map(itemLine).join("")}</ul>`);

/**
 * Every take item, at the top, never aged out: open and in-progress first, then taken and declined
 * with who, when and the load link. Each links to its sweep section when that section is on the
 * page, else to the repo on GitHub (items added by hand have no sweep).
 */
const takesBlock = (items: readonly TakeItem[], sweepIds: ReadonlySet<string>) => {
  const where = (i: TakeItem) => (sweepIds.has(i.sweepId) ? `#sweep-${i.sweepId}` : `https://github.com/${i.repo}`);
  const line = (i: TakeItem) => `<li id="take-${esc(i.id)}"><a href="${esc(where(i))}">${esc(i.repo)}</a> → ${esc(i.desk)}: ${itemLine(i).replace(/^<li[^>]*>/u, "").replace(/<\/li>$/u, "")}</li>`;
  const newest = (a: TakeItem, b: TakeItem) => (b.at ?? b.createdAt).localeCompare(a.at ?? a.createdAt);
  const open = items.filter((i) => i.status === "open" || i.status === "in-progress").toSorted(newest);
  const closed = items.filter((i) => i.status === "taken" || i.status === "declined").toSorted(newest);
  const head =
    open.length === 0
      ? `<h4>Open: nothing waiting to be taken</h4>`
      : `<h4>Open: ${open.length} thing${open.length === 1 ? "" : "s"} worth taking, not yet taken</h4><ul>${open.map(line).join("")}</ul>`;
  const done = closed.length === 0 ? "" : `<h4>Taken and declined (${closed.length})</h4><ul>${closed.map(line).join("")}</ul>`;
  return `<div class="open">${head}${done}<p class="meta">Desks report back with <code>upstream-watch took &lt;repo&gt; &lt;id&gt; --status taken|declined|in-progress [--link https://…]</code> on the host that runs the timer, or by mail to peons/desk.</p></div>`;
};

const repoBlock = (r: RepoEntry, items: readonly TakeItem[]) => {
  const links = [
    `<a href="${esc(r.url)}">repo</a>`,
    ...(r.compareUrl === null ? [] : [`<a href="${esc(r.compareUrl)}">${r.commits} commit${r.commits === 1 ? "" : "s"}</a>`]),
    ...r.releaseUrls.slice(0, 3).map((rel) => `<a href="${esc(rel.url)}">${esc(rel.name)}</a>`),
  ].join(" · ");
  if (r.fyi === true) {
    return `<p>For your information: <a href="${esc(r.compareUrl ?? r.url)}">${esc(r.repo)}</a>: ${esc(r.headline)}</p>`;
  }
  const badges = [
    r.isNewRepo ? `<span class="b new">new repo</span>` : "",
    r.breaksUs ? `<span class="b warn">may break us</span>` : "",
    r.takeScore >= 2 ? `<span class="b take">worth taking</span>` : "",
    r.judged === "fallback" ? `<span class="b dim">not judged</span>` : "",
  ].join("");
  const forDesk = { held: " (its desk was told by hand)", none: "", quiet: "", wake: " (waking note)" }[r.note];
  const route = r.routedTo === null || r.note === "none" ? "" : ` <span class="route">note for ${esc(r.routedTo)}${forDesk}</span>`;
  return `<article><h3><a href="${esc(r.url)}">${esc(r.repo)}</a> ${badges}</h3>
<p class="lede">${esc(r.headline)}</p>
<p>${esc(r.changed)}</p>
<p><b>Take?</b> ${esc(r.take)}</p>
<p><b>Affects us?</b> ${esc(r.affects)}</p>
${r.stuck === undefined ? "" : `<p class="warnline">${esc(r.stuck)}</p>`}
${itemsBlock(items)}
<p class="links">${links}${route}</p></article>`;
};

const unreadableBlock = (list: readonly Unreadable[]) =>
  list.length === 0
    ? ""
    : `<div class="alarm"><h4>Couldn't read ${list.length} repo${list.length === 1 ? "" : "s"}; their bookmarks stay put and the next sweep tries again</h4><ul>${list
        .map((u) => `<li>${esc(u.repo)}: ${esc(u.why)}${u.count >= 3 ? ` <b>stuck since ${esc(pacific(u.since))}</b>` : ""}</li>`)
        .join("")}</ul></div>`;

const sweepBlock = (s: SweepEntry, takes: readonly TakeItem[]) => {
  const top = s.repos.filter((r) => r.takeScore >= 2).toSorted((a, b) => b.takeScore - a.takeScore).slice(0, 5);
  return `<section id="sweep-${esc(s.id)}" data-sweep="${esc(s.id)}">
<h2>${esc(pacific(s.at))}</h2>
<p class="meta">${s.repos.length} of ${s.reposChecked} repos moved · window ${esc(s.window)}${s.note === undefined ? "" : ` · ${esc(s.note)}`}</p>
${unreadableBlock(s.unreadable ?? [])}
${top.length === 0 ? "" : `<div class="top"><h4>Most worth a look</h4><ul>${top.map((r) => `<li><a href="#${esc(`${s.id}-${r.repo}`)}">${esc(r.repo)}</a>: ${esc(r.headline)}</li>`).join("")}</ul></div>`}
${s.repos.toSorted((a, b) => b.takeScore - a.takeScore || b.commits - a.commits).map((r) => `<div id="${esc(`${s.id}-${r.repo}`)}">${repoBlock(r, takes.filter((i) => i.repo === r.repo && i.sweepId === s.id))}</div>`).join("\n")}
</section>`;
};

export const renderPage = (input: { sweeps: readonly SweepEntry[]; takes: readonly TakeItem[]; sources: readonly string[]; checkedId: string; checkedAt: string; reposChecked: number }) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Upstream watch</title>
<style>
:root{color-scheme:light dark;--fg:#1d1d1b;--bg:#fffff8;--dim:#6b6b66;--rule:#ddd;--accent:#a33}
@media (prefers-color-scheme:dark){:root{--fg:#e8e6df;--bg:#151514;--dim:#9a988f;--rule:#333;--accent:#e88}}
body{font:17px/1.55 ui-serif,Georgia,serif;color:var(--fg);background:var(--bg);max-width:46rem;margin:2.5rem auto;padding:0 1.2rem}
h1{font-weight:400;font-size:2rem;margin:0}h2{font-weight:400;border-top:2px solid var(--fg);padding-top:.6rem;margin-top:3rem}
h3{font-size:1.05rem;margin:1.6rem 0 .2rem}h4{margin:.2rem 0;font-size:.95rem}
a{color:inherit;text-decoration-color:var(--dim)}p{margin:.35rem 0}.lede{font-style:italic}
.meta,.links,.route{color:var(--dim);font-size:.85rem}.top{border-left:3px solid #c80;padding:.2rem .9rem;margin:1rem 0}
.alarm{border-left:3px solid var(--accent);padding:.2rem .9rem;margin:1rem 0}.warnline{color:var(--accent);font-size:.9rem}
.top ul,.alarm ul{margin:.2rem 0;padding-left:1.1rem}.b{font:600 .7rem ui-sans-serif,system-ui;text-transform:uppercase;letter-spacing:.04em;padding:.1rem .35rem;border:1px solid currentColor;border-radius:3px;margin-left:.35rem;vertical-align:middle}
.open{border:1px solid var(--rule);padding:.4rem .9rem;margin:1.2rem 0}.open ul,.takes{margin:.3rem 0;padding-left:1.1rem}
.st-open{color:#c80}.st-in-progress{color:#36c}.st-taken{color:#2a7}.st-declined{color:var(--dim)}code{font-size:.85em}
.new{color:#2a7}.warn{color:var(--accent)}.take{color:#c80}.dim{color:var(--dim)}article{border-bottom:1px solid var(--rule);padding-bottom:.8rem}
</style></head><body ${PAGE_MARKER} data-checked="${esc(input.checkedId)}">
<h1>Upstream watch</h1>
<p class="meta">What ${input.sources.map(esc).join(", ")} shipped, read once a day by peons. Newest sweep on top; a sweep where nothing moved adds no section. Last checked ${esc(pacific(input.checkedAt))}, ${input.reposChecked} repos. Owning desks get notes; they decide what to take.</p>
${takesBlock(input.takes, new Set(input.sweeps.map((sw) => sw.id)))}
${input.sweeps.map((s) => sweepBlock(s, input.takes)).join("\n")}
</body></html>
`;
