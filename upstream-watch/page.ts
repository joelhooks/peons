// Render the digest page: every sweep, newest on top, one short paragraph per repo that moved.
// Summaries only: no raw diffs, no tokens, no machine topology.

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
  readonly affects: string;
  readonly breaksUs: boolean;
  readonly routedTo: string | null;
  readonly mailed: "quiet" | "woke" | "held" | "none";
  readonly judged: "peon" | "fallback";
  readonly isNewRepo: boolean;
}

export interface SweepEntry {
  readonly id: string;
  readonly at: string;
  readonly window: string;
  readonly reposChecked: number;
  readonly repos: readonly RepoEntry[];
  readonly note?: string;
}

const esc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

const pacific = (iso: string) =>
  new Date(iso).toLocaleString("en-US", { day: "numeric", hour: "numeric", minute: "2-digit", month: "short", timeZone: "America/Los_Angeles", timeZoneName: "short", weekday: "short" });

const repoBlock = (r: RepoEntry) => {
  const links = [
    `<a href="${esc(r.url)}">repo</a>`,
    ...(r.compareUrl === null ? [] : [`<a href="${esc(r.compareUrl)}">${r.commits} commit${r.commits === 1 ? "" : "s"}</a>`]),
    ...r.releaseUrls.slice(0, 3).map((rel) => `<a href="${esc(rel.url)}">${esc(rel.name)}</a>`),
  ].join(" · ");
  const badges = [
    r.isNewRepo ? `<span class="b new">new repo</span>` : "",
    r.breaksUs ? `<span class="b warn">may break us</span>` : "",
    r.takeScore >= 2 ? `<span class="b take">worth taking</span>` : "",
    r.judged === "fallback" ? `<span class="b dim">not judged</span>` : "",
  ].join("");
  const route = r.routedTo === null ? "" : ` <span class="route">→ ${esc(r.routedTo)}${r.mailed === "held" ? " (already told)" : r.mailed === "woke" ? " (woken)" : ""}</span>`;
  return `<article><h3><a href="${esc(r.url)}">${esc(r.repo)}</a> ${badges}</h3>
<p class="lede">${esc(r.headline)}</p>
<p>${esc(r.changed)}</p>
<p><b>Take?</b> ${esc(r.take)}</p>
<p><b>Affects us?</b> ${esc(r.affects)}</p>
<p class="links">${links}${route}</p></article>`;
};

const sweepBlock = (s: SweepEntry) => {
  const top = s.repos.filter((r) => r.takeScore >= 2).toSorted((a, b) => b.takeScore - a.takeScore).slice(0, 5);
  return `<section id="sweep-${esc(s.id)}" data-sweep="${esc(s.id)}">
<h2>${esc(pacific(s.at))}</h2>
<p class="meta">${s.repos.length} of ${s.reposChecked} repos moved · window ${esc(s.window)}${s.note ? ` · ${esc(s.note)}` : ""}</p>
${top.length === 0 ? "" : `<div class="top"><h4>Most worth a look</h4><ul>${top.map((r) => `<li><a href="#${esc(`${s.id}-${r.repo}`)}">${esc(r.repo)}</a>: ${esc(r.headline)}</li>`).join("")}</ul></div>`}
${s.repos.length === 0 ? "<p>Nothing moved.</p>" : s.repos.toSorted((a, b) => b.takeScore - a.takeScore || b.commits - a.commits).map((r) => `<div id="${esc(`${s.id}-${r.repo}`)}">${repoBlock(r)}</div>`).join("\n")}
</section>`;
};

export const renderPage = (sweeps: readonly SweepEntry[], orgs: readonly string[]) => `<!doctype html>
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
.meta,.links,.route{color:var(--dim);font-size:.85rem}.top{border-left:3px solid var(--accent);padding:.2rem .9rem;margin:1rem 0}
.top ul{margin:.2rem 0;padding-left:1.1rem}.b{font:600 .7rem ui-sans-serif,system-ui;text-transform:uppercase;letter-spacing:.04em;padding:.1rem .35rem;border:1px solid currentColor;border-radius:3px;margin-left:.35rem;vertical-align:middle}
.new{color:#2a7}.warn{color:var(--accent)}.take{color:#c80}.dim{color:var(--dim)}article{border-bottom:1px solid var(--rule);padding-bottom:.8rem}
</style></head><body>
<h1>Upstream watch</h1>
<p class="meta">What ${orgs.map(esc).join(", ")} shipped, read once a day by peons. Newest sweep on top. Each repo's desk got its note quietly; desks decide what to take.</p>
${sweeps.map(sweepBlock).join("\n")}
</body></html>
`;
