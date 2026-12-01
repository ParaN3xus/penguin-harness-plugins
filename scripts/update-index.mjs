// Adds one released version to index.json. Run by the release workflow of a plugin branch, after
// the release asset exists: the row pins the asset's URL and its sha512, which is what the install
// face verifies. Idempotent — re-running a release replaces that version's row instead of adding a
// second one.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const env = process.env;

function required(key) {
  const value = env[key];
  if (value === undefined || value === "") {
    console.error(`[index] ${key} is not set`);
    process.exit(1);
  }
  return value;
}

const name = required("NAME");
const version = required("VERSION");
const tag = required("TAG");
const integrity = required("INTEGRITY");
const repo = required("REPO");
const tarball = required("TARBALL");
const indexFile = required("INDEX_FILE");
const packageJsonFile = required("PACKAGE_JSON");

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
if (!SEMVER.test(version)) {
  console.error(`[index] ${version} is not a semver version`);
  process.exit(1);
}
if (tag !== `${name}-v${version}`) {
  console.error(`[index] tag ${tag} is not ${name}-v${version}`);
  process.exit(1);
}
if (!/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(integrity)) {
  console.error(`[index] ${integrity} is not sha512-<base64>`);
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(packageJsonFile, "utf8"));
const meta = env.META_JSON && existsSync(env.META_JSON)
  ? JSON.parse(readFileSync(env.META_JSON, "utf8"))
  : {};
const repository = `https://github.com/${repo}`;

const row = {
  name,
  ...(meta.title !== undefined ? { title: meta.title } : {}),
  ...(meta.titleZh !== undefined ? { titleZh: meta.titleZh } : {}),
  version,
  description: pkg.description,
  ...(meta.descriptionZh !== undefined ? { descriptionZh: meta.descriptionZh } : {}),
  ...(meta.shortDescription !== undefined ? { shortDescription: meta.shortDescription } : {}),
  ...(meta.shortDescriptionZh !== undefined ? { shortDescriptionZh: meta.shortDescriptionZh } : {}),
  authors: meta.authors ?? [required("AUTHOR")],
  license: pkg.license,
  repository,
  homepage: meta.homepage ?? repository,
  keywords: meta.keywords ?? pkg.keywords ?? [],
  ...(meta.categories !== undefined ? { categories: meta.categories } : {}),
  updatedAt: Math.floor(Date.now() / 1000),
  integrity,
  channels: [
    {
      kind: "github",
      url: `https://github.com/${repo}/releases/download/${tag}/${tarball}`,
    },
  ],
};

const entries = existsSync(indexFile) ? JSON.parse(readFileSync(indexFile, "utf8")) : [];
if (!Array.isArray(entries)) {
  console.error(`[index] ${indexFile} is not an array`);
  process.exit(1);
}

const at = entries.findIndex((entry) => entry?.name === name && entry?.version === version);
if (at >= 0) entries[at] = row;
else entries.push(row);

writeFileSync(indexFile, `${JSON.stringify(entries, null, 2)}\n`);
console.log(`[index] ${name}@${version} ${at >= 0 ? "replaced" : "added"} — ${row.channels[0].url}`);
