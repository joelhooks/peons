import { expect, it } from "vitest";

import { fakeHost, run, toolsWith } from "./support.ts";

const notice = "[Showing lines 1-1598 of 2437 (50.0KB limit). Use offset=1599 to continue.]";
const cut = `private evidence\n\n${notice} \n\t`;
const docs = { patch: cut };
const brief = "Check the patch.";
const workType = "scan";
const workflow = "flow.json";

it.each([
  ["peon_run", { brief, docs, workType }, "docs.patch"],
  ["peon_run", { brief: cut, workType }, "brief"],
  ["peon_swarm", { briefs: [brief], docs, workType }, "docs.patch"],
  ["peon_swarm", { briefs: [brief, cut], workType }, "briefs[1]"],
  ["peon_swarm", { jobs: [{ brief }, { brief, docs }], workType }, "jobs[1].docs.patch"],
  ["peon_swarm", { jobs: [{ brief }, { brief: cut }], workType }, "jobs[1].brief"],
  ["workflow_run", { brief, docs, workflow }, "docs.patch"],
  ["workflow_run", { brief: cut, workflow }, "brief"],
] as const)("%s refuses a cut %s before host access", async (tool, input, field) => {
  const fake = fakeHost();
  const out = await run(toolsWith(fake.host)[tool](input));
  expect(out.isError).toBe(true);
  expect(out.text.split("\n")).toHaveLength(4);
  expect(out.text).toContain(field);
  expect(out.text).toContain('tools.bash({ command: "cat <file>" })');
  expect(out.text).toContain("truncated");
  expect(out.text).toMatch(/only lines 1 to 1598 of 2437.*\nAccepted: .*\nFix: .*offset=1599.*limit.*wc -c.*remove.*notice/iu);
  expect(JSON.stringify(out)).not.toContain("private evidence");
  expect(fake.calls.inspect).toEqual([]);
  expect(fake.calls.submit).toEqual([]);
});

it.each([
  "[Showing lines 4-2003 of 2441. Use offset=2004 to continue.]",
  "[42 more lines in file. Use offset=7 to continue.]",
  "[Line 3 is 2.1MB, exceeds 50.0KB limit. Use bash: sed -n '3p' private path | head -c 51200]",
  "[Showing lines 2-2001 of 2001. Full output: private path]",
  "[Showing lines 22-99 of 99 (50.0KB limit). Could not save the full output: private error]",
  "[Showing last 50.0KB of line 4 (line is 90.1KB). Full output: private path]",
])("recognizes Pi's final notice: %s", async (line) => {
  const fake = fakeHost();
  const out = await run(toolsWith(fake.host).peon_run({ brief: line, workType }));
  expect(out.text).toMatch(/^CutEvidence:/u);
  expect(out.text).not.toContain("private");
  if (line.startsWith("[Line") || line.startsWith("[Showing last")) {
    expect(out.text.split("\n")[2]).toMatch(/fetch line [34] with bash/u);
    expect(out.text).not.toContain("offset=1");
  }
  expect(fake.calls.submit).toEqual([]);
});

it.each(["[1234567890 more lines in file. Use offset=2 to continue.]", notice.replace("2437", "1234567890"), "[Showing last 50.0KB of line 1234567890 (line is 90.1KB). Full output: path]", "[Line 3 is 1234567890.1MB, exceeds 50.0KB limit. Use bash: sed -n '3p' path | head -c 51200]"])("ignores an oversized numeric field in %s", async (line) => {
  const out = await run(toolsWith(fakeHost().host).peon_run({ brief: line, workType }));
  expect(out.isError, out.text).toBe(false);
});

it("accepts a quoted notice and an intentional excerpt without its notice", async () => {
  const fake = fakeHost();
  const out = await run(toolsWith(fake.host).peon_run({ brief, docs: { excerpt: "private evidence", quote: `${cut}\nEnd quote.` }, workType }));
  expect(out.isError, out.text).toBe(false);
  expect(fake.calls.submit).toHaveLength(1);
});
