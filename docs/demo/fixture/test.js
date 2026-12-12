// Zero-dependency test so `npm test` works without a test framework.
const assert = require("node:assert");
const { status } = require("./index.js");

assert.ok(status("deploy ok").includes("deploy ok"));
console.log("1 test passed");
