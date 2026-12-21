// oxlint-disable effecttsgo/node-builtin-import -- This bounded archive adapter uses Node streams and file descriptors.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Yauzl from "yauzl";
import type { SkillPackageBundle, SkillPackageSource } from "@t3tools/contracts";

// oxlint-disable-next-line effecttsgo/extends-native-error -- Sanitized adapter errors are mapped by the service.
export class PackageArchiveError extends Error {}

const MAX_ARCHIVE = 16 * 1024 * 1024;
const MAX_EXPANDED = 2 * 1024 * 1024;
const MAX_FILE = MAX_EXPANDED;
const MAX_ENTRIES = 1_000;
const TIMEOUT_MS = 30_000;

function safePath(value: string): boolean {
  if (!value || value.length > 1024 || value.startsWith("/") || value.includes("\\")) return false;
  return value
    .split("/")
    .every(
      (part) =>
        part.length > 0 &&
        part.length <= 255 &&
        part !== "." &&
        part !== ".." &&
        !/[\x00-\x1f\x7f<>:"|?*]/u.test(part) &&
        !/[. ]$/u.test(part) &&
        !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part) &&
        part.toLowerCase() !== ".git",
    );
}

function githubArchiveUrl(source: Extract<SkillPackageSource, { kind: "git" }>): string {
  // Parse the original string too: URL normalization must not hide credentials, ports or dot segments.
  const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u.exec(
    source.url,
  );
  if (
    !match ||
    !match[1] ||
    !match[2] ||
    match[1] === "." ||
    match[1] === ".." ||
    match[2] === "." ||
    match[2] === ".."
  ) {
    throw new PackageArchiveError(
      "Git source must be a public github.com HTTPS repository URL without credentials or parameters.",
    );
  }
  const ref = source.ref ?? "HEAD";
  if (
    !ref ||
    ref.length > 255 ||
    !/^[A-Za-z0-9_./-]+$/u.test(ref) ||
    ref.startsWith("-") ||
    ref.startsWith("/") ||
    ref.endsWith("/") ||
    ref.includes("..") ||
    ref.includes("//") ||
    ref.endsWith(".")
  ) {
    throw new PackageArchiveError("Invalid Git ref.");
  }
  if (source.subdir !== undefined && !safePath(source.subdir))
    throw new PackageArchiveError("Invalid package subdirectory.");
  return `https://codeload.github.com/${match[1]}/${match[2]}/zip/${encodeURIComponent(ref)}`;
}

async function readLocalArchive(filePath: string): Promise<Buffer> {
  if (!NodePath.isAbsolute(filePath))
    throw new PackageArchiveError("ZIP source must be an absolute server file path.");
  let file: NodeFSP.FileHandle | undefined;
  try {
    file = await NodeFSP.open(
      filePath,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
    );
    const stat = await file.stat();
    if (!stat.isFile()) throw new PackageArchiveError("ZIP source must be a regular file.");
    if (stat.size > MAX_ARCHIVE)
      throw new PackageArchiveError("ZIP archive exceeds the size limit.");
    const buffer = Buffer.allocUnsafe(MAX_ARCHIVE + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_ARCHIVE) throw new PackageArchiveError("ZIP archive exceeds the size limit.");
    return buffer.subarray(0, offset);
  } catch (error) {
    if (
      error instanceof PackageArchiveError &&
      (error.message === "ZIP source must be a regular file." ||
        error.message === "ZIP archive exceeds the size limit.")
    )
      throw error;
    // Raw filesystem errors may contain a user-supplied path.
    throw new PackageArchiveError("Could not read ZIP source as a regular file.");
  } finally {
    await file?.close();
  }
}

async function downloadArchive(url: string): Promise<Buffer> {
  const controller = new AbortController();
  try {
    // oxlint-disable-next-line effecttsgo/global-fetch -- This Promise adapter needs a bounded streaming body and explicit redirect refusal.
    const response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(TIMEOUT_MS)]),
      credentials: "omit",
    });
    if (!response.ok || !response.body)
      throw new PackageArchiveError(
        "Git archive download failed; check that the repository and ref are public.",
      );
    const length = response.headers.get("content-length");
    if (length && (!/^\d+$/u.test(length) || Number(length) > MAX_ARCHIVE))
      throw new PackageArchiveError("Git archive exceeds the size limit.");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > MAX_ARCHIVE) {
        controller.abort();
        throw new PackageArchiveError("Git archive exceeds the size limit.");
      }
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks, size);
  } catch (error) {
    if (
      error instanceof PackageArchiveError &&
      (error.message === "Git archive exceeds the size limit." ||
        error.message.startsWith("Git archive download failed;"))
    )
      throw error;
    throw new PackageArchiveError(
      "Git archive download failed or timed out; redirects are not allowed.",
    );
  }
}

function openArchive(buffer: Buffer): Promise<Yauzl.ZipFile> {
  return new Promise((resolve, reject) => {
    Yauzl.fromBuffer(
      buffer,
      { lazyEntries: true, autoClose: false, validateEntrySizes: true, strictFileNames: true },
      (error, zip) => {
        if (error || !zip) reject(new PackageArchiveError("Invalid ZIP archive."));
        else resolve(zip);
      },
    );
  });
}

function nextEntry(zip: Yauzl.ZipFile): Promise<Yauzl.Entry | null> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      zip.off("entry", onEntry);
      zip.off("end", onEnd);
      zip.off("error", onError);
    };
    const onEntry = (entry: Yauzl.Entry) => {
      cleanup();
      resolve(entry);
    };
    const onEnd = () => {
      cleanup();
      resolve(null);
    };
    const onError = () => {
      cleanup();
      reject(new PackageArchiveError("Invalid ZIP archive entry."));
    };
    zip.once("entry", onEntry);
    zip.once("end", onEnd);
    zip.once("error", onError);
    zip.readEntry();
  });
}

async function readEntry(zip: Yauzl.ZipFile, entry: Yauzl.Entry): Promise<Buffer> {
  const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) => {
    zip.openReadStream(entry, (error, readable) =>
      error || !readable
        ? reject(new PackageArchiveError("Could not read ZIP member."))
        : resolve(readable),
    );
  });
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      const data = Buffer.from(chunk);
      size += data.length;
      if (size > entry.uncompressedSize || size > MAX_FILE)
        throw new PackageArchiveError("ZIP member exceeds the size limit.");
      chunks.push(data);
    }
  } catch {
    throw new PackageArchiveError("Could not safely read ZIP member.");
  }
  return Buffer.concat(chunks, size);
}

async function unpack(
  buffer: Buffer,
  source: Extract<SkillPackageSource, { kind: "git" | "zip" }>,
): Promise<SkillPackageBundle> {
  const zip = await openArchive(buffer);
  // Keep an error listener installed between lazy entry reads.
  let archiveFailed = false;
  zip.on("error", () => {
    archiveFailed = true;
  });
  try {
    if (zip.entryCount > MAX_ENTRIES)
      throw new PackageArchiveError("ZIP archive has too many entries.");
    const entries: SkillPackageBundle["files"][number][] = [];
    const seen = new Map<string, boolean>();
    let expanded = 0;
    for (;;) {
      if (archiveFailed) throw new PackageArchiveError("Invalid ZIP archive.");
      const entry = await nextEntry(zip);
      if (!entry) break;
      const directory = entry.fileName.endsWith("/");
      const name = directory ? entry.fileName.slice(0, -1) : entry.fileName;
      if (!safePath(name)) throw new PackageArchiveError("ZIP archive contains an unsafe path.");
      const mode = entry.externalFileAttributes >>> 16;
      const type = mode & 0o170000;
      if (
        (type !== 0 && type !== (directory ? 0o040000 : 0o100000)) ||
        (entry.generalPurposeBitFlag & 1) !== 0
      )
        throw new PackageArchiveError(
          "ZIP archive contains a link, special file, or encrypted member.",
        );
      const key = name.toLowerCase();
      if (seen.has(key)) throw new PackageArchiveError("ZIP archive contains duplicate paths.");
      for (const [existing, isDirectory] of seen) {
        if (
          (key.startsWith(`${existing}/`) && !isDirectory) ||
          (existing.startsWith(`${key}/`) && !directory)
        )
          throw new PackageArchiveError("ZIP archive contains conflicting paths.");
      }
      seen.set(key, directory);
      if (directory) continue;
      expanded += entry.uncompressedSize;
      if (
        entry.uncompressedSize > MAX_FILE ||
        expanded > MAX_EXPANDED ||
        (entry.uncompressedSize > 1024 * 1024 &&
          entry.uncompressedSize > entry.compressedSize * 200)
      )
        throw new PackageArchiveError("ZIP archive exceeds expansion limits.");
      const bytes = await readEntry(zip, entry);
      entries.push({
        path: name,
        data: bytes.toString("base64"),
        ...(entry.versionMadeBy >>> 8 === 3 && type === 0o100000 && (mode & 0o111) !== 0
          ? { executable: true }
          : {}),
      });
    }
    let prefix = "";
    if (source.kind === "git") {
      const roots = new Set([...seen.keys()].map((name) => name.split("/")[0]));
      if (roots.size !== 1 || entries.some((entry) => !entry.path.includes("/")))
        throw new PackageArchiveError("Git archive must contain a single root directory.");
      prefix = entries[0]?.path.split("/")[0] ?? "";
      if (!prefix) throw new PackageArchiveError("Git archive is empty.");
      prefix += "/";
      if (source.subdir) prefix += `${source.subdir}/`;
    }
    const selected = entries
      .filter((entry) => entry.path.startsWith(prefix))
      .map((entry) => ({ ...entry, path: entry.path.slice(prefix.length) }));
    const skills = selected.filter(
      (entry) => entry.path === "SKILL.md" || entry.path.endsWith("/SKILL.md"),
    );
    if (skills.length !== 1)
      throw new PackageArchiveError("Package must contain exactly one SKILL.md.");
    const skill = skills[0];
    if (!skill) throw new PackageArchiveError("Package must contain exactly one SKILL.md.");
    const root = skill.path.slice(0, -"SKILL.md".length);
    return {
      kind: "bundle",
      files: selected
        .filter((entry) => entry.path.startsWith(root))
        .map((entry) => ({ ...entry, path: entry.path.slice(root.length) })),
    };
  } finally {
    zip.close();
  }
}

export async function readPackageArchive(
  source: Extract<SkillPackageSource, { kind: "git" | "zip" }>,
): Promise<SkillPackageBundle> {
  try {
    const buffer =
      source.kind === "zip"
        ? await readLocalArchive(source.path)
        : await downloadArchive(githubArchiveUrl(source));
    return await unpack(buffer, source);
  } catch (error) {
    if (error instanceof PackageArchiveError) throw error;
    // Do not expose unexpected errors that can include paths or URLs.
    throw new PackageArchiveError("Could not read package archive.");
  }
}
