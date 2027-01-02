// Set the version and move the [Unreleased] changelog entries under it.
// Usage: pnpm release:prepare 1.2.3
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";

const version = process.argv[2];
const path = (file) => new URL(`../${file}`, import.meta.url);
const read = (file) => readFileSync(path(file), "utf8");
const pkg = read("package.json");
const changelog = read("CHANGELOG.md");
const node = read(".nvmrc").trim();
const previous = JSON.parse(pkg).version;

assert.match(version ?? "", /^\d+\.\d+\.\d+$/, "Give a version like 1.2.3");
assert.equal(process.versions.node, node, `Use Node ${node} (.nvmrc) for release checks`);
assert.notEqual(version, previous, `package.json is already ${version}`);
assert(!changelog.includes(`## [${version}]`), `CHANGELOG.md already has ${version}`);

const heading = "## [Unreleased]\n";
const start = changelog.indexOf(heading) + heading.length;
const pending = changelog.slice(start, changelog.indexOf("\n## [", start)).trim();
assert(start >= heading.length && pending, "CHANGELOG.md has nothing under [Unreleased]");

const link = /^\[Unreleased\]: (.+)\/compare\/v.+\.\.\.HEAD$/m;
const repository = link.exec(changelog)?.[1];
assert(repository, "CHANGELOG.md needs an [Unreleased] compare link");

// The local date, as YYYY-MM-DD.
const today = new Date().toLocaleDateString("en-CA");
writeFileSync(
  path("package.json"),
  pkg.replace(`"version": "${previous}"`, `"version": "${version}"`),
);
writeFileSync(
  path("CHANGELOG.md"),
  changelog
    .replace(heading, `${heading}\n## [${version}] - ${today}\n`)
    .replace(
      link,
      `[Unreleased]: ${repository}/compare/v${version}...HEAD\n` +
        `[${version}]: ${repository}/compare/v${previous}...v${version}`,
    ),
);
console.log(`Prepared ${version}. Next: the checks in docs/releases.md.`);
