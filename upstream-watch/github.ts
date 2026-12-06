// Read-only GitHub access for the upstream sweep.
//
// Auth: ShitRat's GitHub App, through its joelhooks installation. An installation token can read any
// public repository, which is all the watchlist needs, and it gets the authenticated 5,000/h budget
// (anonymous is 60/h; anomalyco alone has ~100 repos). The token is down-scoped to contents:read and
// metadata:read, held in memory only, never logged and never written to disk. Joel's gh token is
// never used.
//
// Every call here is a GET. Nothing creates issues, comments, stars or forks.
//
// Errors are loud: any status the caller did not explicitly allow throws GithubError, so a 401, 403,
// 429 or 5xx can never read as "nothing moved" and move a cursor over unseen work.
import { execFile } from "node:child_process";
import { createSign } from "node:crypto";

const API = "https://api.github.com";
const UA = "shitrat-upstream-watch";

export class GithubError extends Error {
  readonly status: number;
  readonly path: string;
  constructor(path: string, status: number) {
    super(`GitHub GET ${path} returned HTTP ${status}`);
    this.path = path;
    this.status = status;
  }
}

const lease = async (name: string): Promise<string> =>
  await new Promise((resolve, reject) => {
    execFile("secrets", ["lease", name, "--ttl", "5m", "--client-id", "upstream-watch"], { maxBuffer: 64 * 1024, timeout: 20_000 }, (failed, stdout) => {
      if (failed !== null || stdout.trim() === "") {
        reject(new Error(`agent-secrets did not lease ${name}; check the secrets user unit (secrets status)`));
      } else {
        resolve(stdout.trim());
      }
    });
  });

const b64url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

const appJwt = (appId: string, pem: string) => {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ exp: now + 540, iat: now - 60, iss: appId }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${head}.${body}`);
  return `${head}.${body}.${b64url(signer.sign(pem))}`;
};

export interface Github {
  /** GET JSON. Throws GithubError unless the status is 200 or listed in `allow` (then data is null). */
  get: <T>(path: string, allow?: readonly number[]) => Promise<{ data: T | null; status: number }>;
  /** GET every page of a list endpoint, up to maxPages. Throws on any non-200 page; `allow` statuses on the first page mean an empty list. */
  list: <T>(path: string, options?: { maxPages?: number; allow?: readonly number[] }) => Promise<{ items: T[]; complete: boolean }>;
  readonly calls: () => number;
  readonly remaining: () => number | null;
}

export const connect = async (): Promise<Github> => {
  const [appId, pem, installation] = await Promise.all([lease("shitrat_github_app_id"), lease("shitrat_github_private_key"), lease("shitrat_github_installation_id_joelhooks")]);
  const minted = await fetch(`${API}/app/installations/${installation}/access_tokens`, {
    body: JSON.stringify({ permissions: { contents: "read", metadata: "read" } }),
    headers: { accept: "application/vnd.github+json", authorization: `Bearer ${appJwt(appId, pem)}`, "user-agent": UA },
    method: "POST",
  });
  if (!minted.ok) {
    throw new Error(`GitHub refused the installation token (HTTP ${minted.status}); check the ShitRat app key in agent-secrets`);
  }
  const { token } = (await minted.json()) as { token: string };
  let calls = 0;
  let remaining: number | null = null;

  const request = async (path: string) => {
    const url = path.startsWith("https://") ? path : `${API}${path}`;
    if (!url.startsWith(`${API}/`)) {
      throw new Error(`refusing a non-GitHub URL: ${url}`);
    }
    for (let attempt = 0; ; attempt += 1) {
      calls += 1;
      const res = await fetch(url, { headers: { accept: "application/vnd.github+json", authorization: `token ${token}`, "user-agent": UA, "x-github-api-version": "2022-11-28" }, method: "GET", signal: AbortSignal.timeout(60_000) });
      const left = res.headers.get("x-ratelimit-remaining");
      if (left !== null) {
        remaining = Number(left);
      }
      // 202 = still computing; 429 and 5xx = transient. Retry a few times, then the caller sees the error.
      if ((res.status === 202 || res.status === 429 || res.status >= 500) && attempt < 3) {
        await new Promise((resolve) => {
          setTimeout(resolve, 3000 * (attempt + 1));
        });
        continue;
      }
      return res;
    }
  };

  const get: Github["get"] = async <T,>(path: string, allow: readonly number[] = []) => {
    const res = await request(path);
    if (res.status === 200) {
      return { data: (await res.json()) as T, status: 200 };
    }
    if (allow.includes(res.status)) {
      return { data: null, status: res.status };
    }
    throw new GithubError(path, res.status);
  };

  const list: Github["list"] = async <T,>(path: string, options: { maxPages?: number; allow?: readonly number[] } = {}) => {
    const items: T[] = [];
    let next: string | null = path.includes("per_page=") ? path : `${path}${path.includes("?") ? "&" : "?"}per_page=100`;
    let page = 0;
    for (; next !== null && page < (options.maxPages ?? 10); page += 1) {
      const res = await request(next);
      if (res.status !== 200) {
        if (page === 0 && (options.allow ?? []).includes(res.status)) {
          return { complete: true, items };
        }
        throw new GithubError(next, res.status);
      }
      items.push(...((await res.json()) as T[]));
      next = /<(?<url>[^>]+)>;\s*rel="next"/u.exec(res.headers.get("link") ?? "")?.groups?.url ?? null;
    }
    return { complete: next === null, items };
  };

  return { calls: () => calls, get, list, remaining: () => remaining };
};
