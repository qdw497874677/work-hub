// oxlint-disable effecttsgo/node-builtin-import -- Local ZIP fixtures exercise the archive boundary.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import { expect, it, vi } from "@effect/vitest";
import { readPackageArchive } from "./PackageArchive.ts";

type Member = { name: string; data?: Buffer; mode?: number; compressed?: boolean; host?: number };
function zip(members: Member[]): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const member of members) {
    const name = Buffer.from(member.name);
    const data = member.data ?? Buffer.alloc(0);
    const body = member.compressed ? NodeZlib.deflateRawSync(data) : data;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(member.compressed ? 8 : 0, 8);
    header.writeUInt32LE(body.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(((member.host ?? 3) << 8) | 20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(member.compressed ? 8 : 0, 10);
    directory.writeUInt32LE(body.length, 20);
    directory.writeUInt32LE(data.length, 24);
    directory.writeUInt16LE(name.length, 28);
    directory.writeUInt32LE(((member.mode ?? 0o100644) << 16) >>> 0, 38);
    directory.writeUInt32LE(offset, 42);
    local.push(header, name, body);
    central.push(directory, name);
    offset += header.length + name.length + body.length;
  }
  const table = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(members.length, 8);
  end.writeUInt16LE(members.length, 10);
  end.writeUInt32LE(table.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, table, end]);
}

async function withZip(members: Member[], run: (file: string) => Promise<void>) {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "skill-archive-"));
  try {
    const file = NodePath.join(dir, "fixture.zip");
    await NodeFSP.writeFile(file, zip(members));
    await run(file);
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
}

it("reads a rooted ZIP with binary files as base64", async () => {
  await withZip(
    [
      { name: "root/SKILL.md", data: Buffer.from("skill") },
      { name: "root/assets/image.bin", data: Buffer.from([0, 255, 1]) },
      { name: "root/scripts/run.sh", data: Buffer.from("run"), mode: 0o107551 },
      { name: "root/scripts/plain.sh", data: Buffer.from("plain"), mode: 0o104644 },
      { name: "root/scripts/dos.sh", data: Buffer.from("dos"), mode: 0o100755, host: 0 },
    ],
    async (file) => {
      await expect(readPackageArchive({ kind: "zip", path: file })).resolves.toEqual({
        kind: "bundle",
        files: [
          { path: "SKILL.md", data: "c2tpbGw=" },
          { path: "assets/image.bin", data: "AP8B" },
          { path: "scripts/run.sh", data: "cnVu", executable: true },
          { path: "scripts/plain.sh", data: "cGxhaW4=" },
          { path: "scripts/dos.sh", data: "ZG9z" },
        ],
      });
    },
  );
});

it("rejects dangerous archives and bounds expanded content", async () => {
  const cases: Member[][] = [
    [{ name: "../SKILL.md" }],
    [{ name: "SKILL.md" }, { name: "skill.md" }],
    [{ name: "SKILL.md" }, { name: "link", mode: 0o120777 }],
    [{ name: "SKILL.md" }, { name: ".git/config" }],
    [{ name: "SKILL.md" }, { name: "nested/SKILL.md" }],
    [{ name: "SKILL.md", data: Buffer.alloc(2 * 1024 * 1024 + 1), compressed: true }],
    [{ name: "SKILL.md", data: Buffer.alloc(1024 * 1024 + 1), compressed: true }],
    [{ name: "file" }, { name: "file/SKILL.md" }],
    Array.from({ length: 1_001 }, (_, index) => ({ name: `file-${index}` })),
  ];
  for (const members of cases) {
    await withZip(members, async (file) => {
      await expect(readPackageArchive({ kind: "zip", path: file })).rejects.toThrow();
    });
  }
});

it("rejects non-absolute or symlink ZIP sources", async () => {
  await expect(readPackageArchive({ kind: "zip", path: "relative.zip" })).rejects.toThrow(
    "absolute",
  );
  await withZip([{ name: "SKILL.md" }], async (file) => {
    const link = `${file}.link`;
    await NodeFSP.symlink(file, link);
    await expect(readPackageArchive({ kind: "zip", path: link })).rejects.toThrow("regular file");
  });
});

it("only accepts public GitHub repository URLs and safe refs and subdirectories", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  try {
    for (const url of [
      "http://github.com/a/b",
      "https://evil.example/a/b",
      "https://user:secret@github.com/a/b",
      "https://github.com/a/b?token=secret",
      "https://github.com:443/a/b",
      "https://github.com/a/../b",
    ]) {
      await expect(readPackageArchive({ kind: "git", url })).rejects.toThrow("github.com");
    }
    await expect(
      readPackageArchive({ kind: "git", url: "https://github.com/a/b", ref: "../secret" }),
    ).rejects.toThrow("ref");
    await expect(
      readPackageArchive({ kind: "git", url: "https://github.com/a/b", subdir: "../secret" }),
    ).rejects.toThrow("subdirectory");
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
  }
});

it("uses fixed codeload HTTPS without redirects and selects a subdirectory", async () => {
  const body = zip([
    { name: "repo-ref/skills/example/SKILL.md", data: Buffer.from("hello") },
    { name: "repo-ref/skills/example/run.sh", data: Buffer.from("run"), mode: 0o100755 },
    { name: "repo-ref/other", data: Buffer.from("other") },
  ]);
  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(new Uint8Array(body)));
  try {
    await expect(
      readPackageArchive({
        kind: "git",
        url: "https://github.com/owner/repo.git",
        ref: "feature/test",
        subdir: "skills/example",
      }),
    ).resolves.toEqual({
      kind: "bundle",
      files: [
        { path: "SKILL.md", data: "aGVsbG8=" },
        { path: "run.sh", data: "cnVu", executable: true },
      ],
    });
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      "https://codeload.github.com/owner/repo/zip/feature%2Ftest",
    );
    expect(fetchSpy.mock.calls[0]?.[1]).toMatchObject({ redirect: "error", credentials: "omit" });
  } finally {
    fetchSpy.mockRestore();
  }
});

it("sanitizes download failures and rejects oversized responses", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  try {
    fetchSpy.mockRejectedValueOnce(new Error("secret token and URL"));
    await expect(
      readPackageArchive({ kind: "git", url: "https://github.com/owner/repo" }),
    ).rejects.toThrow("Git archive download failed or timed out; redirects are not allowed.");
    fetchSpy.mockResolvedValueOnce(
      new Response(new Uint8Array(), { headers: { "content-length": "16777217" } }),
    );
    await expect(
      readPackageArchive({ kind: "git", url: "https://github.com/owner/repo" }),
    ).rejects.toThrow("size limit");
  } finally {
    fetchSpy.mockRestore();
  }
});
