import { homedir } from "node:os";
import { join, relative } from "node:path";
import { realPath } from "./real-paths.ts";

/** Where anything may write: the system's temp folders and devices, and the caches builds and tests keep in the home folder. */
const SCRATCH = ["/private/tmp", "/private/var/tmp", "/private/var/folders", "/dev"];
const CACHES = ["Library/Caches", ".cache", ".npm", ".bun/install/cache"];
/** Where Claude Code saves a login it refreshed. Refused that, it cannot answer. */
const KEYCHAINS = "Library/Keychains";
/** What people write in a Claude Code folder, as opposed to what Claude Code and hooks keep there for themselves. */
const AUTHORED = "skills|agents|commands|hooks|plugins|scripts|rules|output-styles|settings[^/]*|CLAUDE[.]md";

/** Whether `path` lies somewhere inside `folder`, rather than being it. */
function liesInside(folder: string, path: string): boolean {
  const way = relative(folder, path);
  return way !== "" && way !== ".." && !way.startsWith("../");
}

/**
 * `cmd` run so that macOS refuses it, and everything it starts, any write outside the temp folders, the home folder's
 * caches and the agent's own state in `stateFolders`. The `reviewed` folders are refused even where they lie in one of
 * those. A state folder inside a reviewed one, as when a session works in the home folder, stays writable, since the
 * agent cannot run without it; what people write there themselves never is.
 */
export function readOnlyCommand(cmd: string[], reviewed: string[], stateFolders: string[], home = homedir()): string[] {
  const under = (paths: string[]) => paths.map((path) => `(subpath ${JSON.stringify(path)})`).join(" ");
  const startsWith = (path: string, rest: string) => `(regex #"^${path.replace(/[^\w/]/g, "[$&]")}/${rest}")`;
  const states = [...new Set([...stateFolders, join(home, KEYCHAINS)].map(realPath))];
  const work = reviewed.map(realPath);
  const inside = states.filter((state) => work.some((folder) => liesInside(folder, state)));
  // Claude Code also writes beside its folders: a lock named after the folder, and its default account's `.claude.json`.
  const beside = startsWith(realPath(home), "[.]claude([.]json|[^/]*[.]lock)");
  const profile = [
    "(version 1)",
    "(allow default)",
    // macOS runs no setuid program in a sandbox otherwise, and hooks and tests look at processes with this one.
    '(allow process-exec (literal "/bin/ps") (with no-sandbox))',
    "(deny file-write*)",
    `(allow file-write* ${under([...SCRATCH, ...CACHES.map((path) => realPath(join(home, path))), ...states])} ${beside})`,
    `(deny file-write* ${under(work)})`,
    ...(inside.length > 0 ? [`(allow file-write* ${under(inside)} ${beside})`] : []),
    `(deny file-write* ${states.map((state) => startsWith(state, `(${AUTHORED})(/|$)`)).join(" ")})`,
  ].join("\n");
  return ["/usr/bin/sandbox-exec", "-p", profile, ...cmd];
}
