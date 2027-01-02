import { describe, expect, it } from "vitest";
import { parseGithubRepo } from "./github-repo.js";

describe("parseGithubRepo", () => {
  it.each([
    ["git+https://github.com/vercel/next.js.git", "vercel", "next.js"],
    ["https://github.com/vercel/next.js", "vercel", "next.js"],
    ["git@github.com:chalk/chalk.git", "chalk", "chalk"],
    ["git+ssh://git@github.com/o/r.git#main", "o", "r"],
    ["https://github.com/babel/babel/tree/main/packages/core", "babel", "babel"],
    ["https://github.com/chalk/chalk#readme", "chalk", "chalk"],
    ["https://github.com/o/r/issues", "o", "r"],
  ])("%s", (url, owner, repo) => {
    expect(parseGithubRepo(url)).toEqual({ owner, repo });
  });

  it("returns null for other hosts and incomplete URLs", () => {
    expect(parseGithubRepo("https://gitlab.com/o/r")).toBeNull();
    expect(parseGithubRepo("https://github.com/o")).toBeNull();
  });
});
