import { describe, expect, it } from "vitest";

import { sha256, verifyReceipt } from "../scripts/canary/receipt.ts";

const peon = "canary-e-test";
const box = `mischief-peon-box-${peon}`;
const stamp = "20261122T200000Z";
const managed = "session.jsonl";
const renamed = "snapshot/.claude/projects/__escaped__file.jsonl";
const original = "snapshot/.claude/projects/my session.jsonl";
const chunks = new Map([
  [managed, Buffer.from('{"type":"session"}\n')],
  [renamed, Buffer.from("🐀\n")],
]);
const listed = [...chunks].map(([name, data]) => `${sha256(data)}  ${name}\n`).join("");
const byteCount = [...chunks.values()].reduce((sum, chunk) => sum + chunk.length, 0);
const skipped: { path: string; reason: string }[] = [];
const good = {
  box_id: box, bytes: byteCount, files: chunks.size,
  nonData: [{ path: ".claude/projects/socket", type: "Socket" }],
  peon_id: peon, renamed: [{ from: original, to: renamed }],
  schema: "peon-archive.v1", skipped,
};

const fixture = (input: { manifest?: Partial<typeof good>; checksums?: string; receipt?: Record<string, unknown> } = {}) => {
  const checksums = input.checksums ?? listed;
  const checksumHash = sha256(checksums);
  const manifest = JSON.stringify({ ...good, ...input.manifest, manifest_sha256: checksumHash });
  const receipt = JSON.stringify({ box, counts: { skipped: 0 }, manifestJsonSha256: sha256(manifest), peon, sha256: checksumHash, stamp, ...input.receipt });
  const files = new Map([
    ...chunks,
    ["MANIFEST.sha256", Buffer.from(checksums)],
    ["manifest.json", Buffer.from(manifest)],
    ["RECEIPT.json", Buffer.from(receipt)],
  ]);
  const verify = async () => await verifyReceipt({
    expected: { id: `${peon}/${stamp}-${box}`, sha256: checksumHash },
    peon,
    read: async name => {
      const data = files.get(name);
      if (!data) {
        throw new Error(`Fixture is missing ${name}`);
      }
      return await Promise.resolve(data);
    },
  });
  return { files, verify };
};

describe("canary E archive receipt", () => {
  it("checks a renamed snapshot, a live session, and non-data excluded from counts", async () => {
    const inventory = [...chunks].map(([file, data]) => ({ bytes: data.byteLength, file, sha256: sha256(data) }));
    await expect(fixture().verify()).resolves.toMatchObject({ bytes: byteCount, files: 2, inventory, manifestSha256: sha256(listed) });
  });

  it.each([
    { manifest: { files: 3 }, match: /file count/u },
    { manifest: { bytes: byteCount - 1 }, match: /byte count/u },
    { manifest: { renamed: [{ from: original, to: "unlisted" }] }, match: /destinations/u },
    { manifest: { renamed: [{ from: original, to: renamed }, { from: original, to: managed }] }, match: /unique/u },
    { manifest: { nonData: [{ path: original, type: "Socket" }] }, match: /Non-data/u },
    { manifest: { nonData: [{ path: renamed, type: "Socket" }] }, match: /Non-data/u },
    { match: /SHA-256 mismatch/u, receipt: { sha256: "0".repeat(64) } },
    { match: /SHA-256 mismatch/u, receipt: { manifestJsonSha256: "0".repeat(64) } },
    { manifest: { skipped: [{ path: managed, reason: "unreadable" }] }, match: /skipped/u },
    { match: /skipped/u, receipt: { counts: { skipped: 1 } } },
    { checksums: listed.trimEnd(), match: /newline/u },
    { checksums: listed.replace(managed, "../session.jsonl"), match: /Invalid or repeated/u },
    { checksums: listed.replace(renamed, managed), match: /Invalid or repeated/u },
    { match: /different box/u, receipt: { peon: "wrong-box" } },
  ])("rejects $match", async ({ match, ...input }) => {
    await expect(fixture(input).verify()).rejects.toThrow(match);
  });

  it("rejects altered session bytes even when the byte count still matches", async () => {
    const { files, verify } = fixture();
    files.set(managed, Buffer.alloc(byteCount - Buffer.byteLength("🐀\n")));
    await expect(verify()).rejects.toThrow(/session file does not match/u);
  });
});
