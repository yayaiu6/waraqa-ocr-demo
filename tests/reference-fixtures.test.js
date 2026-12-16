import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";

const directory = new URL("./fixtures/reference/", import.meta.url);
const sha256 = /^[a-f0-9]{64}$/;

test("native reference fixtures identify provenance and required stage contracts", async () => {
  const files = (await readdir(directory)).filter((name) => name.endsWith(".json"));
  if (!files.length) {
    const readme = await readFile(new URL("README.md", directory), "utf8");
    assert.match(readme, /not a portable parity fixture/);
    return;
  }
  for (const file of files) {
    const fixture = JSON.parse(await readFile(new URL(file, directory), "utf8"));
    assert.equal(fixture.runtime, "native");
    assert.equal(fixture.waraqa, "0.1.2");
    assert.match(fixture.input.sha256, sha256);
    assert.equal(fixture.page.schema_version, 1);
    assert.ok(Number.isInteger(fixture.page.width) && fixture.page.width > 0);
    assert.ok(Number.isInteger(fixture.page.height) && fixture.page.height > 0);
    for (const stage of ["lines", "layout", "tables", "couplets", "page", "markdown"]) {
      assert.ok(Object.hasOwn(fixture.outputs, stage), `${file}: missing ${stage} output`);
    }
  }
});
