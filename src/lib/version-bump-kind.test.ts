import { describe, it, expect } from "vitest";
import { getUpgradeType, classifyBump, isMajorBump } from "./version-bump-kind.js";

describe("getUpgradeType", () => {
  it("detects major", () => {
    expect(getUpgradeType("1.0.0", "2.0.0")).toBe("major");
    expect(getUpgradeType("1.2.3", "2.1.0")).toBe("major");
  });
  it("detects minor", () => {
    expect(getUpgradeType("1.0.0", "1.1.0")).toBe("minor");
    expect(getUpgradeType("2.3.4", "2.4.0")).toBe("minor");
  });
  it("detects patch", () => {
    expect(getUpgradeType("1.0.0", "1.0.1")).toBe("patch");
    expect(getUpgradeType("3.2.1", "3.2.9")).toBe("patch");
  });
  it("treats uncoercable as major", () => {
    expect(getUpgradeType("not-a-version", "1.0.0")).toBe("major");
  });
});

describe("isMajorBump / classifyBump (debt, badge, radar, workspaces, pr-description)", () => {
  it("does not treat a minor bump as major (regression: '7.5.0' was parsed as major 75)", () => {
    expect(isMajorBump("7.5.0", "7.8.6")).toBe(false);
    expect(classifyBump("7.5.0", "7.8.6")).toBe("minor");
    expect(isMajorBump("1.2.3", "1.10.0")).toBe(false);
    expect(classifyBump("4.17.20", "4.17.21")).toBe("patch");
  });

  it("detects real major bumps, including across digit counts", () => {
    expect(isMajorBump("4.1.0", "6.0.1")).toBe(true);
    expect(isMajorBump("9.9.9", "10.0.0")).toBe(true);
    expect(isMajorBump("18.2.0", "19.0.0")).toBe(true);
  });

  it("is conservative for unparseable versions", () => {
    expect(classifyBump("git", "2.0.0")).toBeNull();
    expect(classifyBump("1.0.0", "linked")).toBeNull();
    expect(isMajorBump("MISSING", "2.0.0")).toBe(false);
  });
});
