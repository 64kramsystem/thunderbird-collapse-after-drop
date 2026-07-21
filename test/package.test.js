import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import test from "node:test";

const xpi = "dist/thunderbird-collapse-after-drop-1.0.0.xpi";

test("package contains only the add-on runtime files", () => {
  execFileSync(process.execPath, ["scripts/package.mjs"], { stdio: "pipe" });

  assert.equal(existsSync(xpi), true);
  const entries = execFileSync("unzip", ["-Z1", xpi], {
    encoding: "utf8",
  })
    .trim()
    .split("\n")
    .filter(entry => !entry.endsWith("/"))
    .sort();
  assert.deepEqual(entries, [
    "LICENSE",
    "api/collapseAfterDrop/implementation.js",
    "api/collapseAfterDrop/schema.json",
    "manifest.json",
  ]);
});
