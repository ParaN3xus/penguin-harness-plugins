# PenguinHarness plugins

A [PenguinHarness](https://github.com/Prism-Shadow/penguin-harness) plugin index, and the plugins it
lists. `main` holds the index; every plugin lives on its own branch.

## Install a plugin from here

Add the index to the app once — **Plugins → Sources → Add source**:

```
https://github.com/ParaN3xus/penguin-harness-plugins/releases/download/index/index.json
```

Then install a plugin from the list, e.g. `mistral-vibe`.

## What is here

| Plugin | Branch | What it does |
| --- | --- | --- |
| `mistral-vibe` | [`mistral-vibe`](../../tree/mistral-vibe) | Marks every chat completion the server sends to the Mistral API with `metadata.call_source = "vibe_code"`, and reads Mistral's thinking content chunks as `reasoning_content` plus text. |

## How this repository is laid out

- **`main`** — `index.json` (the live index), the scripts that maintain it, and the workflow that
  publishes it. Nothing else.
- **one branch per plugin**, named after the package — the package itself at the branch root
  (`package.json`, `src/`, tests) plus the release workflow. `dist/` and `ifaces.json` are build
  outputs: they are not committed, and the release builds them, so the tarball always carries what
  the tagged source produces. `mistral-vibe` is the first one.

## Publishing a version

On the plugin's branch:

```bash
npm version patch      # or minor/major: bumps package.json and makes the commit
git push origin mistral-vibe --follow-tags
```

`npm version` tags the commit `<package>-v<version>` — the plugin branch's `.npmrc` sets
`tag-version-prefix` to it — and `--follow-tags` pushes the tag. The tag starts
`.github/workflows/release.yml`, which:

1. refuses a tag that is not exactly `<package.json name>-v<package.json version>`, or that does not
   point at the head of the plugin's branch;
2. installs, type-checks, rebuilds, and fails if the committed `dist/` or `ifaces.json` differs from
   what the source builds (so a release never ships a stale bundle);
3. runs the tests;
4. packs the tarball, creates the GitHub release for the tag with the tarball attached;
5. adds (or replaces) that version's row in `main`'s `index.json` — with the release asset URL and
   the tarball's `sha512` — and pushes it;
6. uploads the updated `index.json` to the fixed `index` release, which is the URL above.

Index writes are serialized: every workflow that touches the index shares one concurrency group, and
the index commit is rebased and retried against `main` if it moved.

## Joining a new plugin

```bash
git checkout --orphan my-plugin
# package.json at the root, src/, tests/, and .github/workflows/release.yml
```

Copy `release.yml` from the `mistral-vibe` branch; it reads everything else — the package name, its
version, the tag — from `package.json`. The index row is built from `package.json` plus an optional
`plugin-index-entry.json` (titles, Chinese description, categories).

## Checking the index locally

```bash
npm install
npm run check:index
```

It validates `index.json` with the same reader the server uses
(`@prismshadow/penguin-core/plugin-index`), and refuses a row that is not installable (no `sha512`
integrity, no `github` channel, a non-https URL).

## License

MIT
