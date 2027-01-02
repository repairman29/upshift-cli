/** Owner and repository from any GitHub URL form npm metadata uses (https, git+https, git@, ssh). */
export function parseGithubRepo(url: string): { owner: string; repo: string } | null {
  // Names may contain dots ("vercel/next.js"); only a trailing ".git" is not part of the name.
  const m = /github\.com[/:]([^/]+)\/([^/#?]+?)(?:\.git)?(?:[/#?]|$)/.exec(url.trim());
  return m ? { owner: m[1], repo: m[2] } : null;
}
