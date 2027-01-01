import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import path from "path";
import { checkNodeVersion, MIN_NODE_VERSION } from "./doctor.js";

describe("checkNodeVersion", () => {
  it("matches the engines.node floor in package.json", () => {
    const pkg = JSON.parse(readFileSync(path.resolve(__dirname, "..", "..", "package.json"), "utf8"));
    expect(pkg.engines.node).toBe(`>=${MIN_NODE_VERSION}`);
  });

  it("fails Node 18 and early Node 20, which the runtime dependencies don't support", () => {
    expect(checkNodeVersion("v18.20.8").status).toBe("fail");
    expect(checkNodeVersion("v20.16.0").status).toBe("fail");
    expect(checkNodeVersion("v18.20.8").detail).toBe(`v18.20.8 — Node ${MIN_NODE_VERSION}+ required`);
  });

  it("accepts supported versions", () => {
    expect(checkNodeVersion("v20.17.0")).toEqual({ status: "ok", detail: "v20.17.0 — supported" });
    expect(checkNodeVersion("v22.12.0").status).toBe("ok");
    expect(checkNodeVersion("v24.1.0").status).toBe("ok");
  });
});
