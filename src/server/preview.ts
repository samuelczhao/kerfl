import { realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, sep } from "node:path";

/** Files the side panel can show on their own: web pages, Markdown, images and PDFs. */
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

export interface PreviewFile {
  path: string;
  contentType: string;
}

/**
 * Whether `path` may be served to the side panel for a session, and as what. It must be a previewable file or a
 * page asset, at most 50 MB, and either inside the session's folder or written by the session's agent, which
 * `toolSummaries` records. Returns null for anything else.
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
  const contentType = PREVIEW_TYPES[extension] ?? ASSET_TYPES[extension];
  if (!contentType) return null;
  const stat = statSync(real);
  if (!stat.isFile() || stat.size > MAX_BYTES) return null;
  let root = cwd;
  try {
    root = realpathSync(cwd);
  } catch {}
  const inside = real.startsWith(root + sep);
  const written = toolSummaries.some((summary) => summary.includes(path) || summary.includes(real));
  return inside || written ? { path: real, contentType } : null;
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
