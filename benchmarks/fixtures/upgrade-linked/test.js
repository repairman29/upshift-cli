"use strict";
// Every dependency here can move to its latest version, but react and react-dom only together.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");

if (process.env.BENCH_TEST_LOG) fs.appendFileSync(process.env.BENCH_TEST_LOG, "run\n");

test("commander", () => assert.equal(new (require("commander").Command)("x").name(), "x"));
test("dotenv", () => assert.deepEqual(require("dotenv").parse("A=1"), { A: "1" }));
test("lodash", () => assert.equal(require("lodash").camelCase("a-b"), "aB"));
test("react and react-dom", () => {
  const { createElement } = require("react");
  const { renderToString } = require("react-dom/server");
  assert.equal(renderToString(createElement("p", null, "hi")), "<p>hi</p>");
});
test("semver", () => assert.equal(require("semver").inc("1.2.3", "minor"), "1.3.0"));
test("ws", () => assert.equal(typeof require("ws").WebSocketServer, "function"));
test("yargs", () => assert.equal(require("yargs")(["--n", "1"]).parse().n, 1));
