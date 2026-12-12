import { describe, it, expect, afterEach } from "vitest";
import chalk, { chalkStderr } from "chalk";
import { colorLevelFor, applyColorEnv } from "./color.js";

describe("colorLevelFor", () => {
  it("keeps the detected level when NO_COLOR is unset or empty", () => {
    expect(colorLevelFor({}, 3)).toBe(3);
    expect(colorLevelFor({ NO_COLOR: "" }, 2)).toBe(2);
  });

  it("disables colour for any non-empty NO_COLOR value", () => {
    expect(colorLevelFor({ NO_COLOR: "1" }, 3)).toBe(0);
    expect(colorLevelFor({ NO_COLOR: "0" }, 1)).toBe(0); // spec: presence, not truthiness
    expect(colorLevelFor({ NO_COLOR: "true" }, 2)).toBe(0);
  });

  it("lets an explicit FORCE_COLOR win over NO_COLOR", () => {
    expect(colorLevelFor({ NO_COLOR: "1", FORCE_COLOR: "1" }, 1)).toBe(1);
    expect(colorLevelFor({ NO_COLOR: "1", FORCE_COLOR: "3" }, 3)).toBe(3);
  });

  it("does not treat FORCE_COLOR=0/false/empty as forcing colour", () => {
    expect(colorLevelFor({ NO_COLOR: "1", FORCE_COLOR: "0" }, 1)).toBe(0);
    expect(colorLevelFor({ NO_COLOR: "1", FORCE_COLOR: "false" }, 1)).toBe(0);
    expect(colorLevelFor({ NO_COLOR: "1", FORCE_COLOR: "" }, 1)).toBe(0);
  });

  it("never raises a level chalk detected as 0 (non-TTY pipe)", () => {
    expect(colorLevelFor({}, 0)).toBe(0);
  });
});

describe("applyColorEnv", () => {
  const saved = { out: chalk.level, err: chalkStderr.level };
  afterEach(() => {
    chalk.level = saved.out;
    chalkStderr.level = saved.err;
  });

  it("strips ANSI escapes from both stdout and stderr chalk under NO_COLOR=1", () => {
    chalk.level = 3;
    chalkStderr.level = 3;
    applyColorEnv({ NO_COLOR: "1" });
    expect(chalk.red("x")).toBe("x");
    expect(chalkStderr.gray("y")).toBe("y");
  });

  it("leaves colour on without NO_COLOR", () => {
    chalk.level = 1;
    applyColorEnv({});
    expect(chalk.red("x")).toMatch(/\u001b\[/);
  });
});
