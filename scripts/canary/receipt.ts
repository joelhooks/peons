import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";

import { Schema } from "effect";

export const Hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
export const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
export const ExportReceipt = Schema.Struct({ id: Schema.String, location: Schema.String, mirror: Schema.String, sha256: Hash });

const DiskReceipt = Schema.Struct({
  box: Schema.String,
  counts: Schema.Struct({ skipped: Schema.Int }),
  manifestJsonSha256: Hash,
  peon: Schema.String,
  sha256: Hash,
  stamp: Schema.String,
});
const Manifest = Schema.Struct({
  box_id: Schema.String,
  bytes: Schema.Int,
  files: Schema.Int,
  manifest_sha256: Hash,
  nonData: Schema.optionalKey(Schema.Array(Schema.Struct({ path: Schema.String }))),
  peon_id: Schema.String,
  renamed: Schema.optionalKey(Schema.Array(Schema.Struct({ from: Schema.String, to: Schema.String }))),
  schema: Schema.Literal("peon-archive.v1"),
  skipped: Schema.Array(Schema.Unknown),
});

const sessionPath = (name: string) =>
  name.split("/").every(part => part !== "." && part !== ".." && /^[a-zA-Z0-9_.-]+$/u.test(part));

const metadata = new Set(["RECEIPT.json", "manifest.json", "MANIFEST.sha256", "SYMLINKS.tsv"]);

const checksumInventory = (checksums: string, manifest: typeof Manifest.Type) => {
  if (!checksums.endsWith("\n")) {
    throw new Error("MANIFEST.sha256 must contain session entries and end in a newline.");
  }
  const lines = checksums.split("\n").slice(0, -1);
  if (manifest.files !== lines.length) {
    throw new Error("Manifest file count must match the checksum list.");
  }
  const listed = new Map<string, string>();
  for (const line of lines) {
    const groups = /^(?<hash>[a-f0-9]{64}) {2}(?<name>.+)$/u.exec(line)?.groups;
    const { hash, name } = groups ?? {};
    if (hash === undefined || name === undefined || !sessionPath(name) || listed.has(name) || metadata.has(name)) {
      throw new Error("Invalid or repeated session path in MANIFEST.sha256.");
    }
    listed.set(name, hash);
  }
  const from = new Set<string>();
  for (const rename of manifest.renamed ?? []) {
    if (from.has(rename.from) || !listed.has(rename.to)) {
      throw new Error("Rename sources must be unique and destinations must be checksum-listed.");
    }
    from.add(rename.from);
  }
  for (const { path: name } of manifest.nonData ?? []) {
    if (listed.has(name) || from.has(name)) {
      throw new Error("Non-data paths cannot appear in the checksum or rename lists.");
    }
  }
  return listed;
};

export const verifyReceipt = async (input: {
  peon: string;
  expected: Pick<typeof ExportReceipt.Type, "id" | "sha256">;
  read: (name: string) => Promise<Uint8Array>;
}) => {
  const { read, peon, expected } = input;
  const [receiptBytes, manifestBytes, checksumBytes] = await Promise.all([
    read("RECEIPT.json"), read("manifest.json"), read("MANIFEST.sha256"),
  ]);
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  const receipt = Schema.decodeSync(Schema.fromJsonString(DiskReceipt))(utf8.decode(receiptBytes));
  const manifest = Schema.decodeSync(Schema.fromJsonString(Manifest))(utf8.decode(manifestBytes));
  const checksums = utf8.decode(checksumBytes);
  const digest = sha256(checksumBytes);
  const box = `mischief-peon-box-${peon}`;
  if (receipt.box !== box || receipt.peon !== peon || manifest.box_id !== box || manifest.peon_id !== peon || expected.id !== `${peon}/${receipt.stamp}-${box}`) {
    throw new Error("Receipt belongs to a different box or archive ID.");
  }
  if (receipt.sha256 !== digest || manifest.manifest_sha256 !== digest || expected.sha256 !== digest || receipt.manifestJsonSha256 !== sha256(manifestBytes)) {
    throw new Error("Receipt manifest SHA-256 mismatch.");
  }
  if (manifest.skipped.length !== 0 || receipt.counts.skipped !== 0) {
    throw new Error("The archive skipped session entries.");
  }
  const listed = checksumInventory(checksums, manifest);
  let bytes = 0;
  for (const [name, hash] of listed) {
    // oxlint-disable-next-line no-await-in-loop -- Holding every raw session in memory at once is unnecessary.
    const content = await read(name);
    if (sha256(content) !== hash) {
      throw new Error("A session file does not match MANIFEST.sha256.");
    }
    bytes += content.byteLength;
  }
  if (!Number.isSafeInteger(bytes) || manifest.bytes !== bytes) {
    throw new Error("Manifest byte count does not match checksum-listed files.");
  }
  return { bytes, files: listed.size, receiptSha256: sha256(receiptBytes) };
};

export const verifyDiskReceipt = async (peon: string, receipt: typeof ExportReceipt.Type, location: string) => {
  if (!path.isAbsolute(location) || path.basename(location) !== "RECEIPT.json") {
    throw new Error("Expected an absolute path to RECEIPT.json.");
  }
  const root = await realpath(path.dirname(location));
  const verified = await verifyReceipt({
    expected: receipt,
    peon,
    read: async name => {
      const file = path.join(root, name);
      const stat = await lstat(file);
      if (await realpath(file) !== file || !stat.isFile()) {
        throw new Error("Archive entries must be regular files, never links.");
      }
      return await readFile(file);
    },
  });
  return { ...verified, root };
};
