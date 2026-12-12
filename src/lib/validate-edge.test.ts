import { describe, it, expect } from "vitest";
import { webhookUrlSchema, versionSchema, packageNameSchema, fsPathSchema } from "./validate.js";

describe("webhookUrlSchema scheme handling", () => {
  it("accepts upper/mixed-case http(s) schemes (schemes are case-insensitive)", () => {
    expect(webhookUrlSchema.safeParse("HTTPS://hooks.slack.com/services/x").success).toBe(true);
    expect(webhookUrlSchema.safeParse("Http://localhost:8080/hook").success).toBe(true);
  });

  it("still rejects other schemes regardless of case", () => {
    expect(webhookUrlSchema.safeParse("FTP://example.com").success).toBe(false);
    expect(webhookUrlSchema.safeParse("file:///etc/passwd").success).toBe(false);
    expect(webhookUrlSchema.safeParse("data:text/plain,hi").success).toBe(false);
  });
});

describe("boundary lengths", () => {
  it("accepts a 214-char package name and a 64-char version", () => {
    expect(packageNameSchema.safeParse("a".repeat(214)).success).toBe(true);
    expect(versionSchema.safeParse("1.0." + "1".repeat(60)).success).toBe(true);
    expect(versionSchema.safeParse("1.0." + "1".repeat(61)).success).toBe(false);
  });

  it("accepts a 4096-char path and rejects 4097", () => {
    expect(fsPathSchema.safeParse("a".repeat(4096)).success).toBe(true);
    expect(fsPathSchema.safeParse("a".repeat(4097)).success).toBe(false);
  });

  it("rejects non-string inputs", () => {
    expect(packageNameSchema.safeParse(42).success).toBe(false);
    expect(webhookUrlSchema.safeParse(undefined).success).toBe(false);
  });
});
