import { describe, it, expect } from "vitest";
import { getUpgradeType, classifyBump, isMajorBump } from "./version-bump-kind.js";

describe("getUpgradeType edge cases", () => {
  it("treats a major downgrade as major (was misreported as minor/patch)", () => {
    expect(getUpgradeType("2.0.0", "1.9.0")).toBe("major");
    expect(getUpgradeType("2.0.0", "1.0.0")).toBe("major");
  });

  it("treats a minor downgrade within the same major as minor (was misreported as patch)", () => {
    expect(getUpgradeType("1.5.0", "1.3.0")).toBe("minor");
  });

  it("treats identical and patch-level changes as patch", () => {
    expect(getUpgradeType("1.2.3", "1.2.3")).toBe("patch");
    expect(getUpgradeType("1.2.9", "1.2.3")).toBe("patch");
  });

  it("coerces ranges and v-prefixed versions", () => {
    expect(getUpgradeType("^1.2.0", "v1.3.0")).toBe("minor");
    expect(getUpgradeType("~0.9.0", "1.0.0")).toBe("major");
    expect(getUpgradeType("1", "1.1")).toBe("minor");
  });

  it("is safe with empty strings", () => {
    expect(getUpgradeType("", "1.0.0")).toBe("major");
    expect(classifyBump("", "")).toBeNull();
  });
});

describe("isMajorBump", () => {
  it("is false for a downgrade only within the same major", () => {
    expect(isMajorBump("3.4.0", "3.1.0")).toBe(false);
  });
});
