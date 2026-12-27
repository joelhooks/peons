// The research switch, read from a real config file by the real Pi extension. Every Pi on a machine shares
// that file, so the key matters: peonTools belongs to older code and must do nothing here.
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";

import { Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RESEARCH_TOOLS } from "../src/contract.ts";
import { DESK, bodyText, jsonResponse, urlText } from "./support.ts";

// The Pi host provides typebox at runtime. The extension only builds parameter descriptions with it.
vi.mock("typebox", () => ({ Type: new Proxy({}, { get: () => () => ({}) }) }));

const HOST = new URL("http://m.example/").href;
// A runtime path, not a literal: index.ts imports Pi's own packages, whose types this project does not have.
const EXTENSION = new URL("../extensions/pi/index.ts", import.meta.url).pathname;
const Extension = Schema.Struct({ default: Schema.declare((value): value is (pi: unknown) => void => typeof value === "function") });
const Out = Schema.Struct({ content: Schema.Array(Schema.Struct({ text: Schema.String })), isError: Schema.Boolean });
const Submitted = Schema.fromJsonString(Schema.Struct({ docs: Schema.Record(Schema.String, Schema.Json), plan: Schema.Struct({ envelope: Schema.Struct({ tools: Schema.optionalKey(Schema.Array(Schema.String)) }), id: Schema.String }), runId: Schema.String }));

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(nodePath.join(tmpdir(), "peons-switch-"));
  const { privateKey } = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const { crv, d, kty, x, y } = await crypto.subtle.exportKey("jwk", privateKey);
  const key = { crv, d, kty, x, y };
  // A throwaway identity behind a fake `secrets` CLI, so nothing real is leased.
  await mkdir(nodePath.join(dir, "bin"));
  await writeFile(nodePath.join(dir, "identity.json"), JSON.stringify({ agreement: key, did: "did:web:switch.example", signing: key }));
  await writeFile(nodePath.join(dir, "bin", "secrets"), `#!/bin/sh\ncat '${nodePath.join(dir, "identity.json")}'\n`);
  await chmod(nodePath.join(dir, "bin", "secrets"), 0o755);
  vi.stubEnv("PATH", `${nodePath.join(dir, "bin")}:${process.env.PATH ?? ""}`);
  vi.stubEnv("PEONS_CONFIG", nodePath.join(dir, "config.json"));
  vi.stubEnv("PEONS_DESK", DESK);
  for (const name of ["MISCHIEF_HOST", "MISCHIEF_AUDIENCE", "PEONS_IDENTITY_SECRET", "RATKING_NAME"]) {vi.stubEnv(name, "");}
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(dir, { force: true, recursive: true });
});

// One peon_run through the extension as Pi loads it, with this config on disk.
const research = async (config: unknown) => {
  await writeFile(nodePath.join(dir, "config.json"), JSON.stringify(config));
  const sent: (typeof Submitted.Type)[] = [];
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (urlText(input) === `${HOST}inspectRun`) {return await jsonResponse({ _tag: "UnknownRun", runId: "new" }, 422);}
    expect(urlText(input)).toBe(`${HOST}submitPlan`);
    const body = Schema.decodeSync(Submitted)(bodyText(init));
    sent.push(body);
    return await jsonResponse({ docs: body.docs, planId: body.plan.id, planVersion: 1, runId: body.runId, status: "running", transitions: 0, value: "work" });
  });
  // index.ts reads PEONS_CONFIG as it loads.
  vi.resetModules();
  const { default: extension } = Schema.decodeUnknownSync(Extension)(await import(EXTENSION));
  const executes = new Map<string, (...args: readonly unknown[]) => Promise<unknown>>();
  const pi = {
    on: () => {
      // No session events reach this fake host.
    },
    registerTool: (tool: { readonly name: string; readonly execute: (...args: readonly unknown[]) => Promise<unknown> }) => {executes.set(tool.name, tool.execute);},
  };
  extension(pi);
  const raw = await executes.get("peon_run")?.("call", { brief: "Find the current Node.js release.", workType: "research" }, undefined, undefined, { cwd: dir });
  const { content, isError } = Schema.decodeUnknownSync(Out)(raw);
  return { isError, names: [...executes.keys()], sent, text: content.map(({ text }) => text).join("\n") };
};

it("registers only the opted-in desk's box tool; the old fleet decoder ignores the new key", async () => {
  const config = { boxDesks: [DESK], mischiefHost: HOST, researchTools: "on" };
  const previous = Schema.fromJsonString(Schema.Struct({
    mischiefHost: Schema.optionalKey(Schema.String), paused: Schema.optionalKey(Schema.String), researchTools: Schema.optionalKey(Schema.Literals(["on", "off"])),
  }));
  expect(Schema.decodeSync(previous)(JSON.stringify(config))).toEqual({ mischiefHost: HOST, researchTools: "on" });
  const plain = await research({ mischiefHost: HOST });
  const foreign = await research({ ...config, boxDesks: ["other/desk"] });
  const enabled = await research(config);
  expect(plain.names).not.toContain("peon_box");
  expect(foreign.names).toEqual(plain.names);
  expect(enabled.names.toSorted()).toEqual([...plain.names, "peon_box"].toSorted());
  expect(enabled.isError).toBe(false);
});

describe("the researchTools switch", () => {
  it('grants the tools, with no docs, when researchTools is "on"', async () => {
    const { isError, sent, text } = await research({ mischiefHost: HOST, researchTools: "on" });
    expect(isError, text).toBe(false);
    expect(sent).toMatchObject([{ docs: {}, plan: { envelope: { tools: [...RESEARCH_TOOLS] } } }]);
  });

  it.each([
    { config: {}, name: "no switch" },
    { config: { researchTools: "off" }, name: 'researchTools "off"' },
    { config: { peonTools: "on" }, name: 'peonTools "on" alone' },
    { config: { peonTools: "on", researchTools: "off" }, name: 'peonTools "on" with researchTools "off"' },
    { config: { peonTools: { any: "value" } }, name: "a peonTools value older code would refuse" },
  ])("grants nothing with $name", async ({ config }) => {
    const { isError, sent, text } = await research({ mischiefHost: HOST, ...config });
    expect(isError, text).toBe(false);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.plan.envelope).toEqual({});
    expect(Object.keys(sent[0]?.docs ?? {})).toEqual(["peon-frozen", "peon-input"]);
  });

  it.each(["yes", true, "ON"])("refuses researchTools: %j and names the file", async (researchTools) => {
    const { isError, sent, text } = await research({ mischiefHost: HOST, researchTools });
    expect(isError).toBe(true);
    expect(text).toContain("ConfigUnreadable");
    expect(text).toContain('researchTools ("on" or "off")');
    expect(text).toContain(`fix ${nodePath.join(dir, "config.json")}`);
    expect(sent).toEqual([]);
  });
});
