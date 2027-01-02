import { describe, it, expect } from "vitest";
import { groupCoupledUpgrades, type PeerRanges } from "./coupled-upgrades.js";

type Spec = { name: string; from?: string; to?: string; now?: PeerRanges; next?: PeerRanges };

/** Unit names, in the order they would be tried. */
function units(...specs: Spec[]): string[] {
  const candidates = specs.map((s) => ({ name: s.name, current: s.from ?? "1.0.0", target: s.to ?? "2.0.0" }));
  const peers = new Map(specs.map((s) => [s.name, { current: s.now ?? {}, target: s.next ?? {} }]));
  return groupCoupledUpgrades(candidates, peers).map((unit) => unit.map((c) => c.name).join("+"));
}

describe("groupCoupledUpgrades", () => {
  it("joins two packages when each needs the other's new version", () => {
    expect(
      units({ name: "app" }, { name: "core" }, { name: "core-dom", now: { core: "^1.0.0" }, next: { core: "^2.0.0" } })
    ).toEqual(["app", "core+core-dom"]);
  });

  it("joins a chain that only works as a whole", () => {
    expect(
      units(
        { name: "a", now: { b: "^1.0.0" }, next: { b: "^2.0.0" } },
        { name: "b", now: { c: "^1.0.0" }, next: { c: "^2.0.0" } },
        { name: "c" }
      )
    ).toEqual(["a+b+c"]);
  });

  it("keeps packages apart when the peer range fits both versions", () => {
    expect(
      units({ name: "eslint" }, { name: "eslint-config-prettier", now: { eslint: ">=1" }, next: { eslint: ">=1" } })
    ).toEqual(["eslint", "eslint-config-prettier"]);
  });

  it("only orders them when one side can go first, so a failure holds back no more than it must", () => {
    // The plugin's new version accepts both hosts; its old one rejects the new host.
    expect(
      units({ name: "host" }, { name: "plugin", now: { host: "^1.0.0" }, next: { host: "^1.0.0 || ^2.0.0" } })
    ).toEqual(["plugin", "host"]);
  });

  it("does not join packages when moving together would not satisfy the range either", () => {
    expect(units({ name: "host" }, { name: "plugin", now: { host: "^1.0.0" }, next: { host: "^1.0.0" } })).toEqual([
      "host",
      "plugin",
    ]);
  });

  it("joins lockstep families whose peer ranges do not say it", () => {
    expect(units({ name: "@types/react" }, { name: "zod" }, { name: "react" }, { name: "@types/react-dom" })).toEqual([
      "@types/react+react+@types/react-dom",
      "zod",
    ]);
    expect(units({ name: "prisma" }, { name: "@prisma/client" })).toEqual(["prisma+@prisma/client"]);
    expect(units({ name: "next" }, { name: "eslint-config-next" })).toEqual(["next+eslint-config-next"]);
    expect(units({ name: "react-router" }, { name: "react" }, { name: "@types/react-router" })).toHaveLength(3);
  });

  it("ignores ranges it cannot judge", () => {
    expect(
      units({ name: "a", from: "git+ssh://x" }, { name: "b", now: { a: "workspace:*" }, next: { a: "next" } })
    ).toEqual(["a", "b"]);
  });
});
