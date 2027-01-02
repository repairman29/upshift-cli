import { parseGithubRepo } from "../lib/github-repo.js";
import { Command } from "commander";
import chalk from "chalk";
import ora from "ora";
import * as path from "path";
import semver from "semver";
import { writeJson, writeJsonError } from "../lib/json-output.js";
import { createPackageResolver } from "../lib/resolved-package.js";
import { fetchWithRetry, fetchWithTimeout, isTimeoutError } from "../lib/http.js";

interface NpmPackageData {
  versions?: Record<string, { description?: string }>;
  repository?: { url?: string } | string;
  homepage?: string;
  bugs?: { url?: string } | string;
}

interface GithubRelease {
  tag_name: string;
  name?: string;
  body?: string;
  published_at?: string;
  html_url?: string;
  prerelease?: boolean;
}

export function changelogCommand(): Command {
  return new Command("changelog")
    .description("Fetch release notes for a package between two versions")
    .argument("<package>", "Package name (e.g. react, next, vue)")
    .option("--from <version>", "Starting version (default: installed or locked version)")
    .option("--to <version>", "Target version (default: latest)")
    .option("--cwd <path>", "Project directory (to detect installed version)", process.cwd())
    .option("--json", "Output as JSON")
    .option("--limit <n>", "Max releases to show", "10")
    .action(async (packageName: string, options) => {
      const spinner = ora(`Fetching changelog for ${packageName}...`).start();

      try {
        // Detect installed version if --from not specified
        let fromVersion = options.from;
        if (!fromVersion) {
          fromVersion = getCurrentVersion(packageName, path.resolve(options.cwd));
        }

        // Fetch npm metadata to get GitHub URL
        const npmMeta = await fetchNpmMeta(packageName);
        const repoUrl = extractGithubUrl(npmMeta);

        // Fetch latest version if --to not specified
        const toVersion = options.to ?? (await getLatestVersion(packageName));

        spinner.stop();

        // Extract owner/repo from GitHub URL
        const match = repoUrl ? parseGithubRepo(repoUrl) : null;

        if (options.json && !match) {
          writeJson({ package: packageName, from: fromVersion, to: toVersion, repository: null, releases: [] });
          return;
        }

        if (!repoUrl) {
          // Fallback: show npm changelog link
          console.log("");
          console.log(chalk.bold(`  ${packageName}  ${fromVersion ?? "?"} → ${toVersion}`));
          console.log("");
          console.log(chalk.gray("  No GitHub repository found. View changelog at:"));
          console.log(chalk.cyan(`  https://www.npmjs.com/package/${packageName}?activeTab=versions`));
          if (npmMeta.homepage) {
            console.log(chalk.cyan(`  ${npmMeta.homepage}`));
          }
          console.log("");
          return;
        }

        if (!match) {
          console.log(chalk.yellow(`  Could not parse GitHub URL: ${repoUrl}`));
          return;
        }
        const { owner, repo } = match;

        const limit = parseInt(options.limit, 10) || 10;
        const fetched = await fetchGithubReleases(owner, repo, packageName, fromVersion);
        const releases = releasesInRange(fetched, packageName, fromVersion, toVersion)
          .filter((r) => options.json || !r.prerelease)
          .slice(0, limit);

        if (options.json) {
          process.stdout.write(
            JSON.stringify(
              {
                package: packageName,
                from: fromVersion,
                to: toVersion,
                repository: `https://github.com/${owner}/${repo}`,
                releases,
              },
              null,
              2
            ) + "\n"
          );
          return;
        }

        console.log("");
        console.log(chalk.bold(`  ${packageName}  ${fromVersion ?? "?"} → ${toVersion}`));
        console.log(chalk.gray(`  Source: https://github.com/${owner}/${repo}/releases`));
        console.log("");

        if (releases.length === 0) {
          console.log(
            chalk.gray(
              `  No GitHub releases found between ${fromVersion ?? "the first release"} and ${toVersion} (checked the newest ${fetched.length}).`
            )
          );
          console.log("");
          return;
        }

        for (const release of releases) {
          const date = release.published_at
            ? new Date(release.published_at).toLocaleDateString("en-US", {
                month: "short",
                day: "numeric",
                year: "numeric",
              })
            : "";
          const tag = release.name || release.tag_name;
          console.log(chalk.bold.cyan(`  ${tag}`) + (date ? chalk.gray(`  ${date}`) : ""));
          if (release.html_url) console.log(chalk.gray(`  ${release.html_url}`));
          if (release.body) {
            const lines = release.body.trim().split("\n").slice(0, 8);
            for (const line of lines) {
              // Strip markdown heading hashes, keep content
              const clean = line.replace(/^#{1,3}\s*/, "").trim();
              if (clean) console.log(chalk.gray(`    ${clean}`));
            }
            if (release.body.split("\n").length > 8) {
              console.log(chalk.gray(`    ... (see full notes at ${release.html_url})`));
            }
          }
          console.log("");
        }

        console.log(chalk.gray(`  Full releases: https://github.com/${owner}/${repo}/releases`));
        console.log("");
      } catch (err) {
        spinner.fail("Changelog fetch failed");
        if (options.json) writeJsonError(err, "CHANGELOG_FAILED");
        else console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });
}

/** The installed or locked version; undefined when only a range (or nothing) is known. */
function getCurrentVersion(packageName: string, cwd: string): string | undefined {
  const resolved = createPackageResolver(cwd)(packageName, "");
  return resolved.source === "range" ? undefined : resolved.version;
}

/**
 * The version a release tag stands for: "v1.2.3", "1.2", "pkg@1.2.3", "pkg-v1.2.3". Null when the
 * tag has no version, or names another package ("other@1.2.3" in a monorepo).
 */
function releaseVersion(tag: string, packageName: string): string | null {
  const at = tag.lastIndexOf("@");
  if (at > 0 && tag.slice(0, at) !== packageName) return null;
  const m = /(?:^|[@/_-])v?(\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?)(?:\+\S*)?$/.exec(tag);
  return m ? (semver.valid(m[1]) ?? semver.coerce(m[1])?.version ?? null) : null;
}

function bound(version: string | undefined): string | null {
  return version ? (semver.valid(version) ?? semver.coerce(version)?.version ?? null) : null;
}

/** Releases after `from`, up to and including `to`. Unfiltered when no tag carries a version. */
function releasesInRange(
  releases: GithubRelease[],
  packageName: string,
  from: string | undefined,
  to: string
): GithubRelease[] {
  const low = bound(from);
  const high = bound(to);
  if (!releases.some((r) => /\d/.test(r.tag_name))) return releases;
  return releases.filter((r) => {
    const version = releaseVersion(r.tag_name, packageName);
    return version && (!low || semver.gt(version, low)) && (!high || semver.lte(version, high));
  });
}

async function fetchNpmMeta(packageName: string): Promise<NpmPackageData> {
  const res = await fetchWithRetry(`https://registry.npmjs.org/${packageName}/latest`);
  if (!res.ok) throw new Error(`npm registry returned ${res.status} for ${packageName}`);
  return res.json() as Promise<NpmPackageData>;
}

async function getLatestVersion(packageName: string): Promise<string> {
  const res = await fetchWithRetry(`https://registry.npmjs.org/${packageName}/latest`);
  if (!res.ok) return "latest";
  const data = (await res.json()) as { version?: string };
  return data.version ?? "latest";
}

function extractGithubUrl(meta: NpmPackageData): string | null {
  const repoField = typeof meta.repository === "string" ? meta.repository : meta.repository?.url;
  if (repoField?.includes("github.com")) return repoField;
  if (meta.homepage?.includes("github.com")) return meta.homepage;
  const bugsUrl = typeof meta.bugs === "string" ? meta.bugs : meta.bugs?.url;
  if (bugsUrl?.includes("github.com")) return bugsUrl;
  return null;
}

const RELEASES_PER_PAGE = 100;
const MAX_RELEASE_PAGES = 3;

/** Newest releases first, paging back (bounded) until the page that reaches `from`. */
async function fetchGithubReleases(
  owner: string,
  repo: string,
  packageName: string,
  from: string | undefined
): Promise<GithubRelease[]> {
  const low = bound(from);
  const all: GithubRelease[] = [];
  for (let page = 1; page <= MAX_RELEASE_PAGES; page++) {
    const batch = await fetchReleasePage(owner, repo, page);
    all.push(...batch);
    if (batch.length < RELEASES_PER_PAGE || !low) break;
    const oldest = batch
      .map((r) => releaseVersion(r.tag_name, packageName))
      .filter((v) => v !== null)
      .at(-1);
    if (oldest && semver.lte(oldest, low)) break;
  }
  return all;
}

async function fetchReleasePage(owner: string, repo: string, page: number): Promise<GithubRelease[]> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const token = process.env.GITHUB_TOKEN;
  if (token) headers["Authorization"] = `Bearer ${token}`;

  let res: Response;
  try {
    res = await fetchWithTimeout(
      `https://api.github.com/repos/${owner}/${repo}/releases?per_page=${RELEASES_PER_PAGE}&page=${page}`,
      { headers }
    );
  } catch (err) {
    if (isTimeoutError(err)) throw new Error("GitHub API request timed out (check your network or proxy)");
    throw err;
  }

  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`GitHub API returned ${res.status}`);
  return res.json() as Promise<GithubRelease[]>;
}
