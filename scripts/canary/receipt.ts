import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath, statfs } from "node:fs/promises";
import path from "node:path";

import { Schema } from "effect";

import { commandEnv } from "./process.ts";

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
  const inventory: { bytes: number; file: string; sha256: string }[] = [];
  for (const [name, hash] of listed) {
    // oxlint-disable-next-line no-await-in-loop -- Holding every raw session in memory at once is unnecessary.
    const content = await read(name);
    if (sha256(content) !== hash) {
      throw new Error("A session file does not match MANIFEST.sha256.");
    }
    bytes += content.byteLength;
    inventory.push({ bytes: content.byteLength, file: name, sha256: hash });
  }
  if (!Number.isSafeInteger(bytes) || manifest.bytes !== bytes) {
    throw new Error("Manifest byte count does not match checksum-listed files.");
  }
  return { bytes, files: listed.size, inventory, manifestJsonSha256: receipt.manifestJsonSha256, manifestSha256: digest, receiptSha256: sha256(receiptBytes) };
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

export interface ArchiveProof {
  primary: Awaited<ReturnType<typeof verifyDiskReceipt>>;
  receipt: typeof ExportReceipt.Type;
  replica: Awaited<ReturnType<typeof verifyDiskReceipt>>;
  replicaSha256sum: "pass";
}

const smb = new Set([0xff_53_4d_42, 0xfe_53_4d_42]);
const mountedRoot = async (location: string) => {
  const root = await realpath(location);
  // Match the manager's mount fence: a missing mount must not look like an empty replica.
  const { type } = await statfs(root);
  if (!smb.has(type < 0 ? type + 0x1_00_00_00_00 : type)) {
    throw new Error("Custody root is not an SMB mount. Ask the operator to confirm the deployed archive mount.");
  }
  return root;
};

const checkedDirectory = async (dir: string) => {
  const stat = await lstat(dir);
  if (!stat.isDirectory() || await realpath(dir) !== dir) {
    throw new Error("Archive directories must not be symlinks.");
  }
};

export const replicaInventory = async (location: string) => {
  const root = await mountedRoot(location);
  const mountOptions = execFileSync("findmnt", ["--noheadings", "--output", "VFS-OPTIONS", "--target", root], { encoding: "utf-8", env: commandEnv(), timeout: 10_000 }).trim();
  if (!mountOptions.split(",").includes("ro")) {
    throw new Error("The replica must be mounted read-only before custody.");
  }
  return {
    entries: async (peonId: string) => {
      const dir = path.join(root, peonId);
      try {
        await checkedDirectory(dir);
        const entries = await readdir(dir);
        return entries.toSorted();
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
          return [];
        }
        throw error;
      }
    },
    root,
  };
};

export const proveArchives = async (input: { peonId: string; archive: string; primaryRoot: string; replicaRoot: string }): Promise<ArchiveProof> => {
  const { archive, peonId, primaryRoot, replicaRoot } = input;
  const suffix = `-mischief-peon-box-${peonId}`;
  if (!archive.endsWith(suffix) || !/^\d{8}T\d{6}(?:\.\d{3})?Z$/u.test(archive.slice(0, -suffix.length))) {
    throw new Error("Replica entry is not a published archive for this peon.");
  }
  const primaryMount = await mountedRoot(primaryRoot);
  if (primaryMount === replicaRoot || primaryMount.startsWith(`${replicaRoot}${path.sep}`) || replicaRoot.startsWith(`${primaryMount}${path.sep}`)) {
    throw new Error("Primary and replica must be distinct archive roots.");
  }
  return await proveArchiveCopies({ archive, peonId, primaryRoot: primaryMount, replicaRoot });
};

// The CLI calls this only after checking the deployed mount roots.
export const proveArchiveCopies = async ({ archive, peonId, primaryRoot, replicaRoot }: { archive: string; peonId: string; primaryRoot: string; replicaRoot: string }): Promise<ArchiveProof> => {
  const primaryDir = path.join(primaryRoot, peonId, archive);
  const replicaDir = path.join(replicaRoot, peonId, archive);
  await Promise.all([checkedDirectory(primaryDir), checkedDirectory(replicaDir)]);
  const location = path.join(primaryDir, "RECEIPT.json");
  const mirror = path.join(replicaDir, "RECEIPT.json");
  const stat = await lstat(location);
  if (!stat.isFile()) {
    throw new Error("Primary RECEIPT.json is not a regular file.");
  }
  const header = Schema.decodeSync(Schema.fromJsonString(DiskReceipt))(await readFile(location, "utf-8"));
  const receipt = { id: `${peonId}/${archive}`, location, mirror, sha256: header.sha256 };
  const [primary, replica] = await Promise.all([verifyDiskReceipt(peonId, receipt, location), verifyDiskReceipt(peonId, receipt, mirror)]);
  if (primary.receiptSha256 !== replica.receiptSha256) {
    throw new Error("Primary and replica receipts differ.");
  }
  execFileSync("sha256sum", ["--strict", "-c", "MANIFEST.sha256"], { cwd: replicaDir, env: commandEnv(), timeout: 60_000 });
  return { primary, receipt, replica, replicaSha256sum: "pass" };
};
