/**
 * Test fixtures for #58: a fresh clone (package.json + lockfile, no node_modules) shaped like the
 * project the bug was found in. Generated with npm 10.9 / pnpm 10.28 `--lockfile-only`, then trimmed.
 * Test-only: nothing in the CLI imports this file, so it is not bundled.
 */

export const OLIVE_PACKAGE_JSON = {
  name: "olive-like",
  version: "1.0.0",
  private: true,
  dependencies: {
    "@stripe/stripe-js": "^5.10.0",
    "lucide-react": "^0.563.0",
    "web-push": "^3.6.7",
    ms: "^2.1.3",
    react: "^19.0.0",
  },
  devDependencies: { typescript: "~5.4.5", eslint: "^8.57.0", "@typescript-eslint/parser": "^7.0.0" },
};

/** package-lock.json v3 (npm 10 `--package-lock-only`), trimmed to the direct dependencies. */
export const OLIVE_NPM_LOCK = {
  name: "olive-like",
  version: "1.0.0",
  lockfileVersion: 3,
  requires: true,
  packages: {
    "": { name: "olive-like", version: "1.0.0", dependencies: OLIVE_PACKAGE_JSON.dependencies },
    "node_modules/@stripe/stripe-js": { version: "5.10.0", license: "MIT" },
    "node_modules/@typescript-eslint/parser": { version: "7.18.0", dev: true },
    "node_modules/eslint": { version: "8.57.1", dev: true },
    "node_modules/lucide-react": { version: "0.563.0", peerDependencies: { react: "^16.5.1 || ^17 || ^18 || ^19" } },
    "node_modules/ms": { version: "2.1.3" },
    "node_modules/react": { version: "19.3.1" },
    "node_modules/typescript": { version: "5.4.5", dev: true },
    "node_modules/web-push": { version: "3.6.7" },
    "node_modules/web-push/node_modules/ms": { version: "2.0.0" },
  },
};

/** pnpm-lock.yaml v9 (pnpm 10), importers section verbatim. */
export const OLIVE_PNPM_LOCK = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    dependencies:
      '@stripe/stripe-js':
        specifier: ^5.10.0
        version: 5.10.0
      lucide-react:
        specifier: ^0.563.0
        version: 0.563.0(react@19.3.1)
      ms:
        specifier: ^2.1.3
        version: 2.1.3
      react:
        specifier: ^19.0.0
        version: 19.3.1
      web-push:
        specifier: ^3.6.7
        version: 3.6.7
    devDependencies:
      '@typescript-eslint/parser':
        specifier: ^7.0.0
        version: 7.18.0(eslint@8.57.1)(typescript@5.4.5)
      eslint:
        specifier: ^8.57.0
        version: 8.57.1
      typescript:
        specifier: ~5.4.5
        version: 5.4.5

packages:

  '@stripe/stripe-js@5.10.0':
    resolution: {integrity: sha512-x}
    engines: {node: '>=12.16'}

  ms@2.1.3:
    resolution: {integrity: sha512-y}
`;

/** `npm outdated --json` (npm 10.9, exit 1) in that fresh clone: no `current`, devDependencies missing. */
export const OLIVE_NPM_OUTDATED = {
  "@stripe/stripe-js": { wanted: "5.10.0", latest: "10.5.0", dependent: "olive-like" },
  "lucide-react": { wanted: "0.563.0", latest: "1.91.0", dependent: "olive-like" },
  ms: { wanted: "2.1.3", latest: "2.1.3", dependent: "olive-like" },
  react: { wanted: "19.3.1", latest: "19.3.1", dependent: "olive-like" },
  "web-push": { wanted: "3.6.7", latest: "4.0.0", dependent: "olive-like" },
};

/** `pnpm outdated --json` (pnpm 10.28) in the pnpm variant of the fresh clone: no `current`. */
export const OLIVE_PNPM_OUTDATED = {
  "@stripe/stripe-js": { latest: "10.5.0", wanted: "5.10.0", isDeprecated: false, dependencyType: "dependencies" },
  "@typescript-eslint/parser": {
    latest: "8.75.0",
    wanted: "7.18.0",
    isDeprecated: false,
    dependencyType: "devDependencies",
  },
  eslint: { latest: "10.17.0", wanted: "8.57.1", isDeprecated: false, dependencyType: "devDependencies" },
  typescript: { latest: "7.0.2", wanted: "5.4.5", isDeprecated: false, dependencyType: "devDependencies" },
  "web-push": { latest: "4.0.0", wanted: "3.6.7", isDeprecated: false, dependencyType: "dependencies" },
  "lucide-react": { latest: "1.91.0", wanted: "0.563.0", isDeprecated: false, dependencyType: "dependencies" },
};
