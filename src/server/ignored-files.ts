import { access, chmod, constants, copyFile, lstat, mkdir, readdir, readFile, readlink, rm, symlink, utimes } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { git } from "./git.ts";
import { realPath } from "./real-paths.ts";

/**
 * Folders that tools fill by themselves: installed packages, virtual environments, build output and caches. Where git
 * ignores all of one, it goes with the worktree folder it is in. Every other ignored file is put aside.
 */
export const REBUILDABLE_FOLDERS = new Set([
  "node_modules", ".venv", "venv", "__pycache__",
  "dist", "build", "target", ".build", "DerivedData", ".next", ".react-router", ".tsbuild",
  ".cache", ".turbo", ".gradle", ".pytest_cache", ".mypy_cache", ".ruff_cache",
]);

/** Files tools write beside others. TypeScript's record of a build must not outlive its output, or it builds nothing. */
const REBUILDABLE_FILES = /^\.DS_Store$|\.tsbuildinfo$/;

/** How much of a worktree KerfL puts aside. A folder with more of it stays. */
export const MOST_PUT_ASIDE = { bytes: 32 * 1024 * 1024, files: 2000 };

/** Where in the folder a file goes whose place is taken when it is put back. */
export const APART = "kept-by-kerfl";

/** A file, link or folder git ignores and no tool can make again, by its path in the worktree. */
export interface IgnoredFile {
  path: string;
  kind: "file" | "link" | "folder";
  /** Its permissions. */
  mode: number;
  size: number;
  /** When it was last written, in ms. */
  mtimeMs: number;
  /** Where a link points. */
  to?: string;
}

/**
 * Finds the ignored files of the worktree at `path` that would be lost with it, leaving out the worktrees at `except`. It
 * only reads. Returns why the folder has to stay when they are too many or one cannot be read.
 */
export async function filesToPutAside(path: string, except: string[]): Promise<{ kept: string } | { files: IgnoredFile[] }> {
  const listed = await git(path, ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain", "-z", "--ignored=traditional", "--untracked-files=normal"]);
  if (!listed.ok) return { kept: "git cannot read it" };
  // Git names a folder in place of what is in it when all of that is ignored.
  const places = listed.out.split("\0").flatMap((line) => (line.startsWith("!! ") ? [line.slice(3).replace(/\/$/, "")] : []));
  const files: IgnoredFile[] = [];
  let bytes = 0;
  let largest: IgnoredFile | null = null;
  // Grows while the folders in it are read.
  for (const place of places) {
    if (except.includes(place)) continue;
    const name = basename(place);
    try {
      const at = join(path, place);
      const stat = await lstat(at);
      const kind = stat.isFile() ? "file" : stat.isDirectory() ? "folder" : stat.isSymbolicLink() ? "link" : null;
      // A pipe or a socket holds nothing, and whatever made it makes it again.
      if (!kind) continue;
      if (kind === "folder" ? REBUILDABLE_FOLDERS.has(name) : kind === "file" && REBUILDABLE_FILES.test(name)) continue;
      const file: IgnoredFile = { path: place, kind, mode: stat.mode & 0o7777, size: kind === "file" ? stat.size : 0, mtimeMs: stat.mtimeMs };
      if (kind === "folder") for (const inside of await readdir(at)) places.push(`${place}/${inside}`);
      else if (kind === "link") file.to = await readlink(at);
      else await access(at, constants.R_OK);
      files.push(file);
      bytes += file.size;
      if (kind !== "folder" && (!largest || file.size > largest.size)) largest = file;
    } catch {
      return { kept: `KerfL cannot read its ignored ${place}` };
    }
    if (bytes > MOST_PUT_ASIDE.bytes || files.length > MOST_PUT_ASIDE.files) {
      const most = `${MOST_PUT_ASIDE.bytes / 1024 / 1024} MB or ${MOST_PUT_ASIDE.files} files`;
      return { kept: `it has more ignored files than KerfL puts aside, which is ${most}${largest ? `, such as ${largest.path}` : ""}` };
    }
  }
  return { files };
}

/** Whether two readings of the same worktree found the same files, none of them written in between. */
export function sameFiles(before: IgnoredFile[], after: IgnoredFile[]): boolean {
  const marks = (files: IgnoredFile[]) => files.filter(({ kind }) => kind !== "folder").map((file) => JSON.stringify([file.path, file.kind, file.mode, file.size, file.mtimeMs, file.to])).sort();
  return marks(before).join("\n") === marks(after).join("\n");
}

/** Copies `files` of the worktree at `from` to the folder `to`, which nobody but the user can read. What was there before goes. */
export async function putAside(from: string, to: string, files: IgnoredFile[]): Promise<void> {
  await rm(to, { recursive: true, force: true });
  for (const { path, kind } of files) {
    if (kind !== "file") continue;
    const copy = join(to, path);
    await mkdir(dirname(copy), { recursive: true, mode: 0o700 });
    await copyFile(join(from, path), copy);
    await chmod(copy, 0o600);
  }
}

/** Whether what is at `place` is the same as the file that was put aside, or as its copy. */
async function isThere(place: string, copy: string, file: IgnoredFile): Promise<boolean> {
  try {
    if (file.kind === "link") return (await readlink(place)) === file.to;
    return (await lstat(place)).isFile() && (await readFile(place)).equals(await readFile(copy));
  } catch {
    return false;
  }
}

/**
 * Puts `files` that were copied to `from` back into the worktree at `to`, with their permissions and times. One whose place
 * is taken goes into a folder of its own there. Returns the paths of those. In a worktree that `isNew`, only what git tracks
 * takes a place: anything else was made by a hook after the checkout, and is replaced.
 */
export async function putBack(from: string, to: string, files: IgnoredFile[], isNew: boolean): Promise<string[]> {
  if (files.length === 0) return [];
  const listed = await git(to, ["ls-files", "-z"]);
  if (!listed.ok) throw new Error(`git cannot read ${to}`);
  // macOS takes names that differ only in case for the same file.
  const tracked = new Set(listed.out.toLowerCase().split("\0"));
  const root = realPath(to);
  const apart: string[] = [];
  /** Makes the folder a file is to go in. False when the repository has something else there, such as a link to elsewhere. */
  const hasRoom = async (path: string): Promise<boolean> => {
    const folder = dirname(join(to, path));
    if (tracked.has(path.toLowerCase()) || !`${realPath(folder)}${sep}`.startsWith(`${root}${sep}`)) return false;
    return mkdir(folder, { recursive: true }).then(() => true, () => false);
  };
  const isFolder = (path: string) => lstat(path).then((stat) => stat.isDirectory(), () => false);
  const exists = (path: string) => lstat(path).then(() => true, () => false);

  for (const file of files) {
    let place = join(to, file.path);
    const room = await hasRoom(file.path);
    if (file.kind === "folder") {
      if (room) await mkdir(place).catch(() => {});
      continue;
    }
    if (room && !isNew && (await isThere(place, join(from, file.path), file))) continue;
    if (!room || (await isFolder(place)) || (!isNew && (await exists(place)))) {
      apart.push(file.path);
      place = join(to, APART, file.path);
      await mkdir(dirname(place), { recursive: true });
    }
    await rm(place, { force: true });
    if (file.kind === "link") {
      await symlink(file.to!, place);
      continue;
    }
    await copyFile(join(from, file.path), place);
    await chmod(place, file.mode);
    await utimes(place, file.mtimeMs / 1000, file.mtimeMs / 1000);
  }
  // Last, and from the inside out, since one may not allow writing in it.
  for (const { path, mode } of files.filter(({ kind }) => kind === "folder").reverse()) {
    if ((await hasRoom(path)) && (await isFolder(join(to, path)))) await chmod(join(to, path), mode);
  }
  return apart;
}
