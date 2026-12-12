/**
 * Minimal, dependency-free readers for Python manifests (requirements.txt,
 * pyproject.toml in Poetry or PEP 621 form). Tolerant of malformed input:
 * every function returns null/false rather than throwing.
 */

import { existsSync, readFileSync } from "fs";
import path from "path";

/** PEP 503 name normalisation: case-insensitive, runs of `-`, `_`, `.` are equivalent. */
export function normalizePythonName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[-_.]+/g, "-");
}

function readIfExists(file: string): string | null {
  try {
    return existsSync(file) ? readFileSync(file, "utf8") : null;
  } catch {
    return null;
  }
}

/** First concrete version number in a specifier like "==2.31.0", "^1.2", ">=1.0,<2", "~=3.1". */
export function versionFromSpecifier(spec: string): string | null {
  const m = spec.match(/(\d+(?:\.\d+)*(?:[a-zA-Z]+\d*)?)/);
  return m ? m[1] : null;
}

/** requirements.txt: `name[extras]==1.2.3 ; marker  # comment` → "1.2.3" (exact/compatible pins preferred). */
export function findInRequirements(content: string, packageName: string): string | null {
  const want = normalizePythonName(packageName);
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "").trim();
    if (!line || line.startsWith("#") || line.startsWith("-")) continue;
    const m = line.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*([^;]*)/);
    if (!m || normalizePythonName(m[1]) !== want) continue;
    return versionFromSpecifier(m[2]);
  }
  return null;
}

/** Body of a TOML table `[header]` up to the next table header (or EOF). */
function tomlTable(content: string, header: string): string | null {
  const lines = content.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === `[${header}]`);
  if (start === -1) return null;
  const body: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i])) break;
    body.push(lines[i]);
  }
  return body.join("\n");
}

/** pyproject.toml (Poetry tables first, then PEP 621 `[project] dependencies`). */
export function findInPyproject(content: string, packageName: string): string | null {
  const want = normalizePythonName(packageName);

  for (const header of [
    "tool.poetry.dependencies",
    "tool.poetry.group.dev.dependencies",
    "tool.poetry.dev-dependencies",
  ]) {
    const body = tomlTable(content, header);
    if (!body) continue;
    for (const line of body.split("\n")) {
      // requests = "^2.31"   |   "requests" = "^2.31"   |   requests = { version = "^2.31", extras = [...] }
      const m = line.match(/^\s*["']?([A-Za-z0-9][A-Za-z0-9._-]*)["']?\s*=\s*(.*)$/);
      if (!m || normalizePythonName(m[1]) !== want) continue;
      const value = m[2];
      const str = value.match(/^["']([^"']*)["']/) ?? value.match(/version\s*=\s*["']([^"']*)["']/);
      return str ? versionFromSpecifier(str[1]) : null;
    }
  }

  const project = tomlTable(content, "project");
  if (project) {
    // Close on a `]` that ends a line: extras like "pydantic[email]" contain brackets too.
    const deps = project.match(/^\s*dependencies\s*=\s*\[([\s\S]*?)\]\s*(?:#.*)?$/m);
    if (deps) {
      for (const entry of deps[1].matchAll(/["']([^"']+)["']/g)) {
        const found = findInRequirements(entry[1], packageName);
        if (found) return found;
      }
    }
  }
  return null;
}

/** Declared version of `packageName` from requirements.txt or pyproject.toml in `cwd`, or null. */
export function findDeclaredPythonVersion(cwd: string, packageName: string): string | null {
  const req = readIfExists(path.join(cwd, "requirements.txt"));
  const fromReq = req ? findInRequirements(req, packageName) : null;
  if (fromReq) return fromReq;
  const py = readIfExists(path.join(cwd, "pyproject.toml"));
  return py ? findInPyproject(py, packageName) : null;
}

/**
 * A pyproject.toml alone does not mean Poetry (PEP 621 / hatch / uv / setuptools all use it).
 * Poetry projects have a poetry.lock or a `[tool.poetry]` table.
 */
export function isPoetryProject(cwd: string): boolean {
  if (existsSync(path.join(cwd, "poetry.lock"))) return true;
  const py = readIfExists(path.join(cwd, "pyproject.toml"));
  return py != null && /^\s*\[tool\.poetry(?:\.[^\]]+)?\]\s*$/m.test(py);
}

/** pytest is configured if pytest.ini / tox.ini [pytest] / setup.cfg [tool:pytest] / pyproject [tool.pytest...] exists. */
export function hasPytestConfig(cwd: string): boolean {
  if (existsSync(path.join(cwd, "pytest.ini")) || existsSync(path.join(cwd, "conftest.py"))) return true;
  const py = readIfExists(path.join(cwd, "pyproject.toml"));
  if (py && /^\s*\[tool\.pytest[^\]]*\]/m.test(py)) return true;
  const cfg = readIfExists(path.join(cwd, "setup.cfg"));
  if (cfg && /^\s*\[tool:pytest\]/m.test(cfg)) return true;
  const tox = readIfExists(path.join(cwd, "tox.ini"));
  return tox != null && /^\s*\[pytest\]/m.test(tox);
}
