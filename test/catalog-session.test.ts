import { readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";

import { Effect, Schema } from "effect";
import { afterEach, expect, it, vi } from "vitest";

import * as catalog from "../extensions/pi/catalog.ts";

const isArray = (value: Schema.Json): value is Schema.JsonArray => Array.isArray(value);
const fields = (file: Schema.Json) => {
  const names = new Map<string, Set<string>>();
  const visit = (value: Schema.Json, path: string): void => {
    if (isArray(value)) {
      for (const item of value) {visit(item, path);}
      return;
    }
    if (value === null || typeof value !== "object") {return;}
    const keys = names.get(path) ?? new Set<string>();
    names.set(path, keys);
    for (const [key, child] of Object.entries(value)) {
      keys.add(key);
      const field = path === "routes" || path === "scheme.concepts" ? "*" : key;
      visit(child, path === "" ? field : `${path}.${field}`);
    }
  };
  visit(file, "");
  return Object.fromEntries([...names].map(([path, keys]) => [path, [...keys].toSorted().join(" ")]));
};

const pinned = {
  "catalog.json": {
    "": "entries schema",
    entries: "cellReady evidence input kind model needs output owner refusals summary template thinking verify version",
    "entries.evidence": "count repoCount source",
  },
  "routing.json": {
    "": "routes schema scheme version",
    routes: "bugfix feature gather investigation refactor research review scan skim ui work",
    "routes.*": "source specialist status why",
    "routes.*.specialist": "peon profile",
    "routes.*.specialist.profile": "model thinking",
    scheme: "concepts id version",
    "scheme.concepts": "bugfix diagnosis docs feature gather investigation investigation_review refactor research review scan skim ui work",
    "scheme.concepts.*": "broader",
  },
};
for (const [name, expected] of Object.entries(pinned)) {
  it(`pins every field in ${name}`, async () => {
    const raw = await readFile(new URL(`../${name}`, import.meta.url), "utf-8");
    expect(fields(Schema.decodeSync(Schema.fromJsonString(Schema.Json))(raw)), "Open sessions with older code would refuse the whole file. Put new fields somewhere older code never reads.").toEqual(expected);
  });
}

vi.mock("typebox", () => ({ Type: new Proxy({}, { get: () => () => ({}) }) }));
const path = new URL("../extensions/pi/index.ts", import.meta.url).pathname;
const Extension = Schema.Struct({ default: Schema.declare((value): value is (pi: unknown) => unknown => typeof value === "function") });
const { default: extension } = Schema.decodeUnknownSync(Extension)(await import(path));
const Out = Schema.Struct({ content: Schema.Array(Schema.Struct({ text: Schema.String })), isError: Schema.Boolean });
const start = () => {
  const tools = new Map<string, (...args: readonly unknown[]) => Promise<unknown>>();
  const result = extension({
    on: vi.fn(),
    registerTool: (tool: { name: string; execute: (...args: readonly unknown[]) => Promise<unknown> }) => {tools.set(tool.name, tool.execute);},
  });
  expect(result).toBeUndefined();
  return async () => Schema.decodeUnknownSync(Out)(await tools.get("peon_catalog")?.("id", {}, undefined, undefined, { cwd: "/work" }));
};
afterEach(() => {vi.restoreAllMocks();});

it("starts a single background read and shares it with immediate and later calls", async () => {
  const load = vi.spyOn(catalog, "loadCatalog");
  const call = start();
  expect(load).toHaveBeenCalledOnce();
  const results = await Promise.all([call(), call()]);
  for (const out of [...results, await call()]) {expect(out.isError).toBe(false);}
  expect(load).toHaveBeenCalledOnce();
});

const reason = "catalog.json does not decode: entries.2.replacedBy: Expected no excess property";
it("reports the file and bounded reason to a waiting call, then retries", async () => {
  vi.spyOn(catalog, "loadCatalog").mockReturnValueOnce(Effect.fail(`${reason}${"!".repeat(1000)}`));
  const call = start();
  const out = await call();
  const text = out.content.map((item) => item.text).join("");
  expect(out.isError).toBe(true);
  for (const part of ["CatalogUnreadable", reason, "older", "/reload", "new session", "pnpm test"]) {expect(text).toContain(part);}
  expect(text.length).toBeLessThan(800);
  expect(await call()).toMatchObject({ isError: false });
});

const missing = catalog.loadCatalog(new URL("missing-catalog", import.meta.url).pathname);
it("names an unreadable file and its error code without the checkout path", async () => {
  expect(await Effect.runPromise(Effect.flip(missing))).toBe("routing.json is unreadable (ENOENT)");
});

it("survives a broken file even when nobody awaits startup, then reads the repair", async () => {
  const finished = Promise.withResolvers<boolean>();
  const load = vi.spyOn(catalog, "loadCatalog").mockReturnValueOnce(missing.pipe(Effect.ensuring(Effect.sync(() => {finished.resolve(true);}))));
  const call = start();
  expect(load).toHaveBeenCalledOnce();
  await finished.promise;
  // An unhandled rejection here fails the suite.
  await setImmediate();
  expect(await call()).toMatchObject({ isError: false });
  expect(load).toHaveBeenCalledTimes(2);
});
