import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { previewFile, previewHeaders } from "../src/server/preview.ts";

function folders() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "kerfl-preview-")));
  const cwd = join(base, "project");
  const elsewhere = join(base, "elsewhere");
  mkdirSync(cwd);
  mkdirSync(elsewhere);
  return { cwd, elsewhere };
}

test("a page inside the session's folder is served as a sandboxed web page", () => {
  const { cwd } = folders();
  writeFileSync(join(cwd, "report.html"), "<h1>hi</h1>");

  const file = previewFile(join(cwd, "report.html"), cwd, []);

  expect(file?.contentType).toBe("text/html; charset=utf-8");
  expect(previewHeaders(file!.contentType)["content-security-policy"]).toBe("sandbox allow-scripts");
});

test("a file outside the folder is served only when the session's agent wrote it", () => {
  const { cwd, elsewhere } = folders();
  const chart = join(elsewhere, "chart.png");
  writeFileSync(chart, "png");

  expect(previewFile(chart, cwd, [])).toBeNull();
  expect(previewFile(chart, cwd, [chart])?.contentType).toBe("image/png");
});

test("files that are not previews or page assets, relative paths and symlinks out of the folder are refused", () => {
  const { cwd, elsewhere } = folders();
  writeFileSync(join(cwd, ".env"), "SECRET=1");
  writeFileSync(join(elsewhere, "secret.html"), "secret");
  symlinkSync(join(elsewhere, "secret.html"), join(cwd, "link.html"));

  expect(previewFile(join(cwd, ".env"), cwd, [])).toBeNull();
  expect(previewFile("report.html", cwd, [])).toBeNull();
  expect(previewFile(join(cwd, "link.html"), cwd, [])).toBeNull();
});
