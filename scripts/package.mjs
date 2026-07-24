import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const output = "dist/thunderbird-collapse-after-drop-1.0.1.xpi";
const files = [
  "manifest.json",
  "api/collapseAfterDrop/schema.json",
  "api/collapseAfterDrop/implementation.js",
  "LICENSE",
];

mkdirSync("dist", { recursive: true });
rmSync(output, { force: true });
execFileSync("zip", ["-X", "-q", resolve(output), ...files], {
  stdio: "inherit",
});
console.log(output);
