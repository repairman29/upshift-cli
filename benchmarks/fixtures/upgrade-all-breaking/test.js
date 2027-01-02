"use strict";
// The latest version of every dependency here breaks this code, so the only right result is no change at all.
// package.json uses tabs and has no final newline on purpose: a rollback must keep both.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");

if (process.env.BENCH_TEST_LOG) fs.appendFileSync(process.env.BENCH_TEST_LOG, "run\n");

// The interrupt check stops the tool while it is testing an upgraded tree. Waiting here gives it a fixed moment to do so.
const upgraded = ["chalk", "glob", "p-limit"].some(
  (name) =>
    !/^[348]\./.test(JSON.parse(fs.readFileSync(`${__dirname}/node_modules/${name}/package.json`, "utf8")).version)
);
if (process.env.BENCH_HOLD && upgraded) {
  fs.writeFileSync(process.env.BENCH_HOLD, "");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000);
}

test("chalk", () => assert.match(require("chalk").red("x"), /x/));
test("glob", async () => {
  const glob = require("glob");
  const found = await new Promise((resolve, reject) => {
    glob("*.js", { cwd: __dirname }, (err, files) => (err ? reject(err) : resolve(files)));
  });
  assert.ok(found.includes("test.js"));
});
test("p-limit", async () => assert.equal(await require("p-limit")(1)(() => 1), 1));
