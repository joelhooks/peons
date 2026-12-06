// Read-only GitHub access for the upstream sweep.
//
// Auth: ShitRat's GitHub App, through its joelhooks installation. An installation token can read any
// public repository, which is all the watchlist needs, and it gets the authenticated 5,000/h budget
// (anonymous is 60/h; anomalyco alone has ~100 repos). The token is down-scoped to contents:read and
// metadata:read, held in memory only, never logged and never written to disk. Joel's gh token is
// never used.
//
// Every call here is a GET. Nothing creates issues, comments, stars or forks.
import { execFile } from "node:child_process";
import { createSign } from "node:crypto";

const API = "https://api.github.com";
const UA = "shitrat-upstream-watch";

const lease = (name: string): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile("secrets", ["lease", name, "--ttl", "5m", "--client-id", "upstream-watch"], { maxBuffer: 64 * 1024, timeout: 20_000 }, (failed, stdout) => {
      if (failed !== null || stdout.trim() === "") reject(new Error(`agent-secrets did not lease ${name}; check the secrets user unit (secrets status)`));
      else resolve(stdout.trim());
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
  /** GET a REST path (or absolute api.github.com URL); returns parsed JSON (null unless 200) and the headers. */
  get: <T>(path: string, accept?: string) => Promise<{ data: T | null; headers: Headers; status: number }>;
  /** GET every page of a list endpoint, up to maxPages. */
  list: <T>(path: string, maxPages?: number) => Promise<T[]>;
  /** GET raw text (diffs, changelog files). Empty unless 200. */
  text: (path: string, accept: string) => Promise<string>;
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
  if (!minted.ok) throw new Error(`GitHub refused the installation token (HTTP ${minted.status}); check the ShitRat app key in agent-secrets`);
  const { token } = (await minted.json()) as { token: string };
  let calls = 0;
  let remaining: number | null = null;

  const request = async (path: string, accept: string) => {
    const url = path.startsWith("https://") ? path : `${API}${path}`;
    if (!url.startsWith(`${API}/`)) throw new Error(`refusing a non-GitHub URL: ${url}`);
    for (let attempt = 0; ; attempt++) {
      calls++;
      const res = await fetch(url, { headers: { accept, authorization: `token ${token}`, "user-agent": UA, "x-github-api-version": "2022-11-28" }, method: "GET", signal: AbortSignal.timeout(60_000) });
      const left = res.headers.get("x-ratelimit-remaining");
      if (left !== null) remaining = Number(left);
      // 202 = GitHub is still computing; 5xx = transient. Retry a few times, then hand back what we have.
      if ((res.status === 202 || res.status >= 500) && attempt < 3) {
        await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
        continue;
      }
      return res;
    }
  };

  const get: Github["get"] = async <T,>(path: string, accept = "application/vnd.github+json") => {
    const res = await request(path, accept);
    // 409 = empty repository, 404 = gone; callers treat a null as "nothing there".
    const data = res.status === 200 ? ((await res.json()) as T) : null;
    return { data, headers: res.headers, status: res.status };
  };

  const list: Github["list"] = async <T,>(path: string, maxPages = 10) => {
    const out: T[] = [];
    let next: string | null = path.includes("per_page=") ? path : `${path}${path.includes("?") ? "&" : "?"}per_page=100`;
    for (let page = 0; next !== null && page < maxPages; page++) {
      const { data, headers, status }: { data: T[] | null; headers: Headers; status: number } = await get<T[]>(next);
      if (status !== 200 || !Array.isArray(data)) break;
      out.push(...data);
      next = /<([^>]+)>;\s*rel="next"/u.exec(headers.get("link") ?? "")?.[1] ?? null;
    }
    return out;
  };

  const text: Github["text"] = async (path, accept) => {
    const res = await request(path, accept);
    return res.status === 200 ? await res.text() : "";
  };

  return { calls: () => calls, get, list, remaining: () => remaining, text };
};
