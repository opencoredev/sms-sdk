// Syncs packages/sms-sdk/package.json's version into src/version.ts so
// serverInfo.version survives bundling without runtime fs/JSON imports.
// Runs after `changeset version`.
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const packageDir = resolve(import.meta.dir, "../packages/sms-sdk");
const rawPackageJson: unknown = JSON.parse(await readFile(resolve(packageDir, "package.json"), "utf8"));
const version =
  typeof rawPackageJson === "object" &&
  rawPackageJson !== null &&
  "version" in rawPackageJson &&
  typeof rawPackageJson.version === "string" &&
  rawPackageJson.version.length > 0
    ? rawPackageJson.version
    : undefined;

if (version === undefined) {
  throw new Error(`Could not read a non-empty version string from ${resolve(packageDir, "package.json")}.`);
}

const versionFile = resolve(packageDir, "src/version.ts");
const declaration = /export const SDK_VERSION = "[^"]*";/;
const current = await readFile(versionFile, "utf8");

if (!declaration.test(current)) {
  throw new Error(`Could not find the SDK_VERSION declaration in ${versionFile}.`);
}

await writeFile(
  versionFile,
  current.replace(declaration, `export const SDK_VERSION = ${JSON.stringify(version)};`),
);

console.log(`SDK_VERSION = ${version}`);
