import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const readJson = async path => JSON.parse(await readFile(path, "utf8"));

test("manifest targets Thunderbird 140 without stable API permissions", async () => {
  const manifest = await readJson("manifest.json");

  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, "Collapse After Drop");
  assert.equal(manifest.version, "1.0.1");
  assert.equal(
    manifest.browser_specific_settings.gecko.strict_min_version,
    "140.0"
  );
  assert.equal(
    manifest.browser_specific_settings.gecko.strict_max_version,
    "140.*"
  );
  assert.deepEqual(manifest.permissions ?? [], []);
});

test("manifest loads the Experiment for Thunderbird startup", async () => {
  const manifest = await readJson("manifest.json");
  const experiment = manifest.experiment_apis.collapseAfterDrop;
  const [schema] = await readJson("api/collapseAfterDrop/schema.json");

  assert.equal(manifest.background, undefined);
  assert.equal(experiment.schema, "api/collapseAfterDrop/schema.json");
  assert.deepEqual(experiment.parent.scopes, ["addon_parent"]);
  assert.deepEqual(experiment.parent.paths, [["collapseAfterDrop"]]);
  assert.deepEqual(experiment.parent.events, ["startup"]);
  assert.equal(
    experiment.parent.script,
    "api/collapseAfterDrop/implementation.js"
  );
  assert.equal(schema.namespace, "collapseAfterDrop");
  assert.deepEqual(schema.functions ?? [], []);
});
