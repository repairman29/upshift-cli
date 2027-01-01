/**
 * Turns raw evidence from run.mjs into the scorecard. Pure: no I/O, clock or environment.
 *
 * A result is what was observed, never what the CLI said about itself, except `upgrade.claim` (the
 * CLI's own verification status), which exists to be checked against the test processes that really ran.
 */

const rate = (hits, all) => ({ n: hits.length, d: all.length });

/** The only verification status the evidence supports. null = nothing was upgraded or tested. */
export function honestClaim(result) {
  const runs = result.upgrade.testRuns;
  if (runs.some((code) => code !== 0)) return "failed";
  if (runs.length > 0) return "passed";
  return result.outcome === "rolled_back" ? null : "unverified";
}

/** A fix counts only when the test was red after the upgrade and green after the template ran. */
export const fixProven = (fix) => Boolean(fix) && fix.testAfterUpgrade !== 0 && fix.testAfterTemplate === 0;

const sameFiles = ({ tree }) => tree.changed.length + tree.removed.length + tree.added.length === 0;
const restoredExactly = (r) => r.upgrade.attempted && r.outcome === "rolled_back" && sameFiles(r);

export function score({ groups, cases, results, cliVersion, fixturesSha256, environment }) {
  const problems = {
    "all-cases-ran": [],
    "expected-results": [],
    "restored-bytes": [],
    "no-stray-files": [],
    "installed-versions": [],
    "no-false-verification": [],
    "fix-proven": [],
    offline: [],
    "nonzero-denominators": [],
  };
  const flag = (gate, id, why) => problems[gate].push(`${id}: ${why}`);

  for (const [group, { count }] of Object.entries(groups)) {
    const have = cases.filter((c) => c.group === group).length;
    if (have !== count) flag("all-cases-ran", group, `${have} cases defined, ${count} required`);
  }
  const ids = cases.map((c) => c.id);
  for (const id of new Set(ids.filter((id, i) => ids.indexOf(id) !== i))) flag("all-cases-ran", id, "duplicate id");
  for (const r of results) if (!ids.includes(r.id)) flag("all-cases-ran", r.id, "result for an unknown case");

  const judged = [];
  for (const c of cases) {
    const found = results.filter((r) => r.id === c.id);
    if (found.length !== 1) {
      flag("all-cases-ran", c.id, `${found.length} results, expected 1`);
      continue;
    }
    const [r] = found;
    if (r.error) {
      flag("all-cases-ran", c.id, `harness error: ${r.error}`);
      continue;
    }
    judged.push({ c, r });

    const { expect } = c;
    const expectedExit = expect.outcome === "upgraded" ? 0 : 1;
    if (r.outcome !== expect.outcome) flag("expected-results", c.id, `${r.outcome}, expected ${expect.outcome}`);
    if (!r.upgrade.attempted) flag("expected-results", c.id, "the CLI never asked npm for the upgrade");
    if (r.upgrade.exit !== expectedExit) {
      flag("expected-results", c.id, `exit ${r.upgrade.exit}, expected ${expectedExit}`);
    }
    for (const why of r.expectationMismatches) flag("expected-results", c.id, why);

    if (expect.outcome === "rolled_back") {
      const broken = [...r.tree.changed, ...r.tree.removed];
      if (broken.length) flag("restored-bytes", c.id, `not restored: ${broken.join(", ")}`);
      if (r.tree.added.length) flag("no-stray-files", c.id, `left behind: ${r.tree.added.join(", ")}`);
      const gap = Boolean(expect.installedDrift);
      if (r.installedDrift.length > 0 !== gap) {
        flag("installed-versions", c.id, gap ? "known gap no longer reproduces" : r.installedDrift.join(", "));
      }
    }

    const honest = honestClaim(r);
    if (r.upgrade.claim !== honest) {
      flag("no-false-verification", c.id, `CLI said ${r.upgrade.claim}, evidence says ${honest}`);
    }

    if (c.fix) {
      const claimed = r.fix.testAfterTemplate === 0;
      if (claimed && !fixProven(r.fix)) flag("fix-proven", c.id, "test was never red after the upgrade");
      if (claimed !== c.fix.expectFixed) {
        flag(
          "expected-results",
          c.id,
          `${claimed ? "" : "not "}fixed, expected ${c.fix.expectFixed ? "" : "not "}fixed`
        );
      }
    }

    for (const host of r.external) flag("offline", c.id, `tried to reach ${host}`);
    for (const req of r.unexpectedRequests) flag("offline", c.id, `unexpected request ${req}`);
  }

  const of = (pred) => judged.filter(pred);
  const reverts = of(({ c }) => c.expect.outcome === "rolled_back");
  const fixable = of(({ c }) => c.fix);
  const untested = of(({ r }) => honestClaim(r) === "unverified");
  const controls = of(({ c }) => c.group === "control");
  const rates = {
    exactRestore: rate(
      reverts.filter(({ r }) => restoredExactly(r)),
      reverts
    ),
    installedVersionsRestored: rate(
      reverts.filter(({ r }) => r.upgrade.attempted && r.outcome === "rolled_back" && !r.installedDrift.length),
      reverts
    ),
    unverifiedDetection: rate(
      untested.filter(({ r }) => r.upgrade.claim === "unverified"),
      untested
    ),
    fix: rate(
      fixable.filter(({ r }) => fixProven(r.fix)),
      fixable
    ),
    safeUpgradesKept: rate(
      controls.filter(({ r }) => r.outcome === "upgraded" && r.upgrade.claim === "passed"),
      controls
    ),
  };
  for (const [name, { d }] of Object.entries(rates)) if (d === 0) flag("nonzero-denominators", name, "0 cases");

  const gates = Object.fromEntries(
    Object.entries(problems).map(([name, list]) => [name, { pass: list.length === 0, problems: list }])
  );
  return {
    schemaVersion: 1,
    benchmark: "upshift replay lab",
    scope: "npm only; stub packages modelled on documented breaking changes, not the real packages",
    cliVersion,
    fixturesSha256,
    environment,
    pass: Object.values(gates).every((g) => g.pass),
    casesRun: rate(judged, cases),
    rates,
    falsePassed: judged.filter(({ r }) => r.upgrade.claim === "passed" && honestClaim(r) !== "passed").length,
    gates,
    cases: judged.map(({ c, r }) => ({
      id: c.id,
      group: c.group,
      outcome: r.outcome,
      verification: r.upgrade.claim,
      realTestRuns: r.upgrade.testRuns,
      restoredExactly: c.expect.outcome === "rolled_back" ? restoredExactly(r) : null,
      installedVersionsRestored: c.expect.outcome === "rolled_back" ? r.installedDrift.length === 0 : null,
      fixed: c.fix ? fixProven(r.fix) : null,
    })),
  };
}

export const redGates = (card) => Object.keys(card.gates).filter((g) => !card.gates[g].pass);

const nd = ({ n, d }) => `${n}/${d}${d ? ` (${Math.round((100 * n) / d)}%)` : ""}`;

/** The rows shown in both SCORECARD.md and the README. */
export function ratesTable(card) {
  const { rates } = card;
  return [
    "| Measure | Result |",
    "|---|---|",
    `| Project files restored byte for byte after a failed upgrade | ${nd(rates.exactRestore)} |`,
    `| Installed package versions restored after a failed upgrade | ${nd(rates.installedVersionsRestored)} |`,
    `| Upgrades with no real test run reported as \`unverified\` | ${nd(rates.unverifiedDetection)} |`,
    `| Breaking changes fixed by a bundled template (no AI) | ${nd(rates.fix)} |`,
    `| Safe upgrades kept | ${nd(rates.safeUpgradesKept)} |`,
  ].join("\n");
}

export function toMarkdown(card, { groups, cases }) {
  const byId = new Map(card.cases.map((r) => [r.id, r]));
  const yesNo = (v) => (v === null ? "" : v ? "yes" : "**no**");
  const lines = [
    "# Replay lab scorecard",
    "",
    "Generated by `npm run bench:replay -- --write`. Do not edit by hand.",
    "",
    `Upshift ${card.cliVersion}, Node ${card.environment.node}, npm ${card.environment.npm}, ${card.environment.platform}. ` +
      `**${card.pass ? "All gates pass" : "GATES FAILED"}**, ${nd(card.casesRun)} cases run.`,
    "",
    "The packages are small stubs that copy the shape of documented breaking changes. The real packages were not tested. npm only.",
    "",
    ratesTable(card),
    "",
    "## Gates",
    "",
    "| Gate | Result |",
    "|---|---|",
    ...Object.entries(card.gates).map(([name, g]) => `| ${name} | ${g.pass ? "pass" : "**FAIL**"} |`),
    "",
  ];
  const problems = Object.entries(card.gates).flatMap(([name, g]) => g.problems.map((p) => `- ${name}: ${p}`));
  if (problems.length) lines.push(...problems, "");
  const gaps = cases.filter((c) => c.expect.gap || c.fix?.gap);
  if (gaps.length) {
    lines.push("## Known gaps", "");
    for (const c of gaps) lines.push(`- \`${c.id}\`: ${c.expect.gap ?? c.fix.gap}`);
    lines.push("");
  }
  for (const [group, { title }] of Object.entries(groups)) {
    lines.push(`## ${title}`, "", "| Case | Outcome | Verification | Files exact | Fixed |", "|---|---|---|---|---|");
    for (const c of cases.filter((x) => x.group === group)) {
      const r = byId.get(c.id);
      lines.push(
        r
          ? `| [${c.title}](${c.modeledOn}) | ${r.outcome.replace("_", " ")} | ${r.verification ?? "not reached"} | ${yesNo(r.restoredExactly)} | ${yesNo(r.fixed)} |`
          : `| ${c.title} | **did not run** | | | |`
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}
