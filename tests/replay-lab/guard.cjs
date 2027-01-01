/**
 * Preloaded (NODE_OPTIONS=--require) into every Node process a replay case starts: the CLI, npm and the
 * project's tests. It writes the evidence the judge uses instead of trusting what the CLI prints:
 *  - one line when a process exits, with its script, arguments and exit code (did npm try
 *    the upgrade? did a real test run happen?),
 *  - one line per blocked connection to anything but loopback (did the run need the network?).
 */
const fs = require("fs");
const net = require("net");
const path = require("path");

const logFile = process.env.REPLAY_LAB_LOG;
const log = (entry) => fs.appendFileSync(logFile, JSON.stringify(entry) + "\n");

if (logFile) {
  process.on("exit", (code) => {
    const [, script = "", ...args] = process.argv;
    log({ type: "exit", script: path.basename(script), args, code: process.exitCode ?? code });
  });

  const LOOPBACK = /^(localhost|127(\.\d+){3}|::1|\[::1\])$/;
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    // connect(options) | connect(port, host) | connect(path) | connect([options, cb]) from net.connect()
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const isPort = typeof first === "number" || /^\d+$/.test(String(first));
    const options = isPort ? { host: args[1] } : typeof first === "string" ? { path: first } : (first ?? {});
    const host = typeof options.host === "string" ? options.host : "localhost";
    if (!options.path && !LOOPBACK.test(host)) {
      log({ type: "external", host });
      const err = Object.assign(new Error(`replay lab: blocked connection to ${host}`), { code: "ENETUNREACH" });
      process.nextTick(() => this.destroy(err));
      return this;
    }
    return connect.apply(this, args);
  };
}
