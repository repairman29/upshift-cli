// CommonJS on purpose: chalk@5 is ESM-only, so `require("chalk").green`
// breaks after a major upgrade. That is the breakage the demo catches.
const chalk = require("chalk");

function status(message) {
  return chalk.green(`✔ ${message}`);
}

module.exports = { status };
