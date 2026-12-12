import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import {
  findDeclaredPythonVersion,
  findInPyproject,
  findInRequirements,
  hasPytestConfig,
  isPoetryProject,
  normalizePythonName,
} from "./python-manifest.js";

const dirs: string[] = [];
function project(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "upshift-pyman-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(dir, name), content);
  return dir;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("normalizePythonName (PEP 503)", () => {
  it("treats case and -_. runs as equivalent", () => {
    expect(normalizePythonName("Zope.Interface")).toBe("zope-interface");
    expect(normalizePythonName("typing__extensions")).toBe("typing-extensions");
  });
});

describe("findInRequirements", () => {
  const req = [
    "# pinned deps",
    "-r base.txt",
    "--index-url https://example.invalid/simple",
    "Requests[security]==2.31.0 ; python_version >= '3.8'  # http",
    "typing_extensions~=4.7",
    "numpy>=1.24,<2",
    "unpinned-pkg",
    "",
  ].join("\r\n");

  it("handles extras, markers, comments, CRLF and name normalisation", () => {
    expect(findInRequirements(req, "requests")).toBe("2.31.0");
    expect(findInRequirements(req, "typing-extensions")).toBe("4.7");
    expect(findInRequirements(req, "numpy")).toBe("1.24");
  });

  it("returns null for unpinned, absent, or option lines", () => {
    expect(findInRequirements(req, "unpinned-pkg")).toBeNull();
    expect(findInRequirements(req, "flask")).toBeNull();
    expect(findInRequirements(req, "base.txt")).toBeNull();
  });

  it("does not treat a prefix as a match (requests vs requests-oauthlib)", () => {
    expect(findInRequirements("requests-oauthlib==1.3.1\n", "requests")).toBeNull();
  });
});

describe("findInPyproject", () => {
  it("reads unquoted Poetry keys, including inline tables and a table at EOF", () => {
    const toml = [
      "[tool.poetry]",
      'name = "app"',
      "",
      "[tool.poetry.dependencies]",
      'python = "^3.11"',
      'requests = "^2.31"',
      'Django = { version = "~4.2", extras = ["argon2"] }',
    ].join("\n"); // no trailing table header after dependencies
    expect(findInPyproject(toml, "requests")).toBe("2.31");
    expect(findInPyproject(toml, "django")).toBe("4.2");
  });

  it("reads PEP 621 [project] dependencies", () => {
    const toml = '[project]\nname = "x"\ndependencies = [\n  "httpx>=0.27",\n  "pydantic[email]==2.6.1",\n]\n';
    expect(findInPyproject(toml, "httpx")).toBe("0.27");
    expect(findInPyproject(toml, "pydantic")).toBe("2.6.1");
  });

  it("returns null (no throw) for malformed TOML", () => {
    expect(findInPyproject("[[[not toml\n= = =\n[project\ndependencies = [", "requests")).toBeNull();
  });
});

describe("findDeclaredPythonVersion", () => {
  it("prefers requirements.txt, falls back to pyproject.toml, null for an empty repo", () => {
    expect(findDeclaredPythonVersion(project({ "requirements.txt": "flask==3.0.2\n" }), "flask")).toBe("3.0.2");
    expect(
      findDeclaredPythonVersion(project({ "pyproject.toml": '[project]\ndependencies = ["flask>=2.3"]\n' }), "flask")
    ).toBe("2.3");
    expect(findDeclaredPythonVersion(project({}), "flask")).toBeNull();
  });
});

describe("isPoetryProject", () => {
  it("is false for a PEP 621 / hatch pyproject without poetry markers", () => {
    expect(isPoetryProject(project({ "pyproject.toml": '[project]\nname = "x"\n[tool.hatch]\n' }))).toBe(false);
  });
  it("is true with poetry.lock or a [tool.poetry] table", () => {
    expect(isPoetryProject(project({ "pyproject.toml": "[project]\n", "poetry.lock": "" }))).toBe(true);
    expect(isPoetryProject(project({ "pyproject.toml": '[tool.poetry]\nname = "x"\n' }))).toBe(true);
    expect(isPoetryProject(project({ "pyproject.toml": "[tool.poetry.dependencies]\n" }))).toBe(true);
  });
});

describe("hasPytestConfig", () => {
  it("detects real pytest configuration, not just the presence of setup.cfg", () => {
    expect(hasPytestConfig(project({ "setup.cfg": "[metadata]\nname = x\n" }))).toBe(false);
    expect(hasPytestConfig(project({ "setup.cfg": "[tool:pytest]\naddopts = -q\n" }))).toBe(true);
    expect(hasPytestConfig(project({ "pyproject.toml": "[tool.pytest.ini_options]\n" }))).toBe(true);
    expect(hasPytestConfig(project({ "pytest.ini": "[pytest]\n" }))).toBe(true);
    expect(hasPytestConfig(project({ "tox.ini": "[pytest]\n" }))).toBe(true);
  });
});
