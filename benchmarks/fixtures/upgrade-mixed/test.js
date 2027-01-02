"use strict";
// Ordinary uses of each dependency. Nothing here pins a version: an upgrade fails a test only if the API it uses changed.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

if (process.env.BENCH_TEST_LOG) fs.appendFileSync(process.env.BENCH_TEST_LOG, "run\n");

test("chalk", () => assert.match(require("chalk").red("x"), /x/));
test("commander", () => {
  const { Command } = require("commander");
  const program = new Command().option("-p, --port <n>", "port", "80");
  program.parse(["node", "app", "--port", "3000"]);
  assert.equal(program.opts().port, "3000");
});
test("date-fns", () => {
  const { addDays, format } = require("date-fns");
  assert.equal(format(addDays(new Date(2024, 0, 31), 1), "yyyy-MM-dd"), "2024-02-01");
});
test("dotenv", () => assert.deepEqual(require("dotenv").parse("A=1\nB='two'"), { A: "1", B: "two" }));
test("express", async () => {
  const express = require("express");
  const app = express();
  app.get("/hello", (req, res) => res.json({ ok: true }));
  app.get("*", (req, res) => res.status(404).send("nope"));
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    assert.deepEqual(await (await fetch(`${base}/hello`)).json(), { ok: true });
    assert.equal((await fetch(`${base}/other`)).status, 404);
  } finally {
    server.close();
  }
});
test("glob", async () => {
  const glob = require("glob");
  const files = await new Promise((resolve, reject) => {
    glob("*.js", { cwd: __dirname }, (err, found) => (err ? reject(err) : resolve(found)));
  });
  assert.ok(files.includes(path.basename(__filename)));
});
test("lodash", () => assert.deepEqual(require("lodash").chunk([1, 2, 3], 2), [[1, 2], [3]]));
test("nanoid", () => assert.equal(require("nanoid").nanoid(10).length, 10));
test("p-limit", async () => {
  const limit = require("p-limit")(1);
  assert.deepEqual(await Promise.all([limit(() => 1), limit(() => 2)]), [1, 2]);
});
test("semver", () => assert.ok(require("semver").satisfies("1.2.3", "^1.0.0")));
test("uuid", () => assert.match(require("uuid").v4(), /^[0-9a-f-]{36}$/));
test("zod", () => {
  const { z } = require("zod");
  assert.equal(z.object({ name: z.string().min(1) }).safeParse({ name: "" }).success, false);
});
test("eslint with the airbnb config", async () => {
  const { ESLint } = require("eslint");
  const eslint = new ESLint({ useEslintrc: false, overrideConfig: { extends: ["airbnb-base"], env: { node: true } } });
  const [result] = await eslint.lintText("var a = 1;\n");
  assert.ok(result.messages.some((m) => m.ruleId === "no-var"));
});
