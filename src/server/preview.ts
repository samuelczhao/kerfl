import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, sep } from "node:path";

/** Files the side panel can show on their own: web pages, Markdown, images, PDFs, videos and sound. */
export const PREVIEW_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
};

/** Files a previewed web page may load beside it. */
const ASSET_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".ico": "image/x-icon",
};

const MAX_BYTES = 50 * 1024 * 1024;
const MEDIA_MAX_BYTES = 8 * 1024 * 1024 * 1024;
const TEXT_MAX_BYTES = 2 * 1024 * 1024;
const TEXT_SNIFF_BYTES = 8192;
const KEY_FILE = /\.(pem|key|p12|pfx|keystore|jks)$|(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/i;

/** Hidden files and folders (.env, .ssh/…) and key files, which the plain-text view never serves. */
function isPrivate(path: string): boolean {
  return path.split(sep).some((part) => part.startsWith(".") && part.length > 1) || KEY_FILE.test(path);
}

/** Whether a file reads as text: no NUL byte in its first 8 KB. */
function looksLikeText(path: string): boolean {
  const handle = openSync(path, "r");
  try {
    const head = Buffer.alloc(TEXT_SNIFF_BYTES);
    const read = readSync(handle, head, 0, TEXT_SNIFF_BYTES, 0);
    return !head.subarray(0, read).includes(0);
  } finally {
    closeSync(handle);
  }
}

export interface PreviewFile {
  path: string;
  contentType: string;
}

/**
 * Whether `path` may be served to the side panel for a session, and as what. It must be a previewable file or a
 * page asset of at most 50 MB (a video or sound file of at most 8 GB, which plays as it loads), or any other text file of at most 2 MB that is not hidden or a key, served as plain text; and it must be
 * inside the session's folder or written by the session's agent, which `toolSummaries` records. Returns null
 * for anything else.
 */
export function previewFile(path: string, cwd: string, toolSummaries: string[]): PreviewFile | null {
  if (!isAbsolute(path)) return null;
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    return null;
  }
  const extension = extname(real).toLowerCase();
  const stat = statSync(real);
  if (!stat.isFile()) return null;
  const known = PREVIEW_TYPES[extension] ?? ASSET_TYPES[extension];
  let root = cwd;
  try {
    root = realpathSync(cwd);
  } catch {}
  const inside = real.startsWith(root + sep);
  const shown = inside ? real.slice(root.length + 1) : real;
  const servesText = !known && !isPrivate(shown) && stat.size <= TEXT_MAX_BYTES && looksLikeText(real);
  const contentType = known ?? (servesText ? "text/plain; charset=utf-8" : null);
  const media = /^(video|audio)\//.test(contentType ?? "");
  if (!contentType || stat.size > (media ? MEDIA_MAX_BYTES : MAX_BYTES)) return null;
  const written = toolSummaries.some((summary) => summary.includes(path) || summary.includes(real));
  return inside || written ? { path: real, contentType } : null;
}

/**
 * Whether an agent may show the user the file at `path` (absolute, or relative to `cwd`) in the conversation: any
 * file the side panel can show, wherever it is, except inside a hidden folder or a key. Returns its real path and type.
 */
export function sendableFile(path: string, cwd: string): PreviewFile | null {
  const absolute = isAbsolute(path) ? path : `${cwd}${sep}${path.replace(/^\.\//, "")}`;
  let real: string;
  try {
    real = realpathSync(absolute);
  } catch {
    return null;
  }
  if (isPrivate(real)) return null;
  return previewFile(real, cwd, [real]);
}

/** Response headers for a previewed file. Web pages and SVGs run sandboxed, in an origin of their own, so they cannot use KerfL. */
export function previewHeaders(contentType: string): Record<string, string> {
  const active = contentType.startsWith("text/html") || contentType.startsWith("image/svg");
  return {
    "content-type": contentType,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...(active ? { "content-security-policy": "sandbox allow-scripts" } : {}),
  };
}
