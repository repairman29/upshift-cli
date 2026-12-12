import { lstatSync, realpathSync } from "fs";
import path from "path";

/**
 * Path-containment helpers for anything that writes to files discovered by
 * walking a project tree. A cloned repository can contain a symlink such as
 * `src/x.js -> ~/.bashrc.js` or a symlinked directory pointing outside the
 * project; without these checks a codemod "fix" would rewrite that target.
 */

function realpathOrNull(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

/** True when `candidate` is `root` or lies inside it (lexically; no fs access). */
export function isLexicallyInside(root: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * True when `candidate`, after resolving every symlink, is a regular file
 * located inside `root` (also symlink-resolved). Missing files return false.
 */
export function isRealFileInside(root: string, candidate: string): boolean {
  const realRoot = realpathOrNull(root);
  if (!realRoot) return false;
  const abs = path.isAbsolute(candidate) ? candidate : path.join(root, candidate);
  const realFile = realpathOrNull(abs);
  if (!realFile) return false;
  try {
    if (!lstatSync(realFile).isFile()) return false;
  } catch {
    return false;
  }
  return isLexicallyInside(realRoot, realFile);
}

/** Keep only files whose real (symlink-resolved) location is a regular file inside `root`. */
export function filterFilesInsideRoot(root: string, files: string[]): string[] {
  return files.filter((f) => isRealFileInside(root, f));
}
