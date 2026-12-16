# @dodd-zone/dodd

The installer and command line for [Dodd](https://dodd.zone), a local operations
center for AI-assisted work. It downloads a prebuilt, verified release of the
[Dodd core](https://github.com/Dodd-Zone/dodd), so you need neither Git nor pnpm.

## Install

You need Node 24 or newer. Then:

```bash
npx @dodd-zone/dodd@latest setup
```

To have the `dodd` command on your PATH afterwards:

```bash
npm install -g @dodd-zone/dodd
```

Releases exist for Windows x64, Linux x64 and macOS on Apple silicon (macOS is not
yet tested on a real Mac). On other systems, install the core from source (see its
README).

## What `dodd setup` does

1. Checks Node and the platform.
2. Picks the org folder: `~/dodd`, or the one you give with `--org <folder>`. If the
   folder exists and holds something other than Dodd, it asks first (with `--yes` it
   refuses, unless you named the folder with `--org`). A folder left by a setup that
   failed counts as Dodd's, so running setup again just works.
3. Downloads this platform's core release from GitHub Releases and verifies it (below).
4. Installs it side by side, so later updates and rollbacks never touch a running copy:

   ```text
   <org>/dodd-core                 link to versions/dodd-core@X.Y.Z
   <org>/versions/state.json       which version is current
   <org>/versions/cache/           the downloaded files and what was checked
   <org>/versions/dodd-core@X.Y.Z/ the release, with .dodd-release-receipt.json
   <org>/versions/old/             released lock files (pruned after a week)
   ```

5. Records the org in `~/.dodd/installs.json`.
6. Hands over to the core's own setup (`node <org>/dodd-core/ops/scripts/dodd.mjs setup
   --org <org> [--yes]`), which creates the workspace, offers packs and the harness
   integrations, and starts the dashboard. A core without that step yet stops here
   with a message (exit code 3).

Options: `--org <folder>`, `--yes` (no questions), `--tag vX.Y.Z` (a given release
instead of the latest), `--from <folder>` (offline: a folder holding the tarball, its
`.dodd-release.json` and `SHA256SUMS`). Anything else is passed to the core's setup.

## Every other command

`dodd <command>` runs the core's command line, `<org>/dodd-core/ops/scripts/dodd.mjs`,
for example `dodd start`, `dodd open`, `dodd update`, `dodd rollback`, `dodd doctor`. The
org is the one given with `--org`, else the org recorded in `~/.dodd/installs.json`
that holds the folder you are in, else the last one `setup` recorded. A `dodd-core`
folder that merely sits above you (in a cloned repository, or one someone created at
the top of a drive) is never run on its own.

Before it runs an installed release, `dodd` checks that `<org>/dodd-core` points into
`<org>/versions/`, that `versions/state.json` names that version as current, and that
the release folder holds its install receipt. A git checkout of the core runs only
when you name its org with `--org`.

## How the download is verified

Before anything is extracted or run, in this order:

1. The release comes from the GitHub Releases API of `Dodd-Zone/dodd`, and its tag
   names a commit on `main` (GitHub's compare API). A tag off `main` is refused.
2. The tarball and the release manifest (`dodd-release.json`) hash to their lines in
   the release's `SHA256SUMS`, and to the digests GitHub reports for the assets.
3. The manifest names this repository, version, commit and platform.
4. When the [GitHub CLI](https://cli.github.com) is installed (found on PATH only) and signed in,
   `gh attestation verify` checks that the tarball was built by the core's release
   workflow at that tag. Without `gh` this is recorded as `not-checked` and the
   install goes on; a failed check stops it.
5. The tarball is unpacked in memory with a size limit taken from the manifest, read
   by a strict tar reader (octal fields, checksums, end marker, no links, no paths
   that leave the folder, no duplicates or names that differ only in case or Unicode
   form, no `:`), and must hold exactly the files the manifest lists.
6. The extracted files are hashed again against the manifest; only then is the
   receipt written and the `dodd-core` link set.

With `--from`, steps 1 and 4 cannot run and the receipt says so
(`not-checked-offline`). The checks are a copy of the core's
`ops/scripts/lib/release-fetch.mjs`; a test keeps the two identical.

To check a release by hand:

```bash
gh release download v0.61.0 --repo Dodd-Zone/dodd --pattern 'dodd-core-0.61.0-linux-x64.*' --pattern SHA256SUMS
sha256sum --check --ignore-missing SHA256SUMS
gh attestation verify dodd-core-0.61.0-linux-x64.tar.gz --repo Dodd-Zone/dodd \
  --signer-workflow Dodd-Zone/dodd/.github/workflows/release-artifacts.yml \
  --source-ref refs/tags/v0.61.0 --deny-self-hosted-runners
```

This package itself is published from this repository's `publish.yml` workflow with
npm trusted publishing, so npm shows its provenance; `npm audit signatures` checks it.
It has no dependencies.

## Contributing and releasing

See the [contributing guide](CONTRIBUTING.md). Changes are listed in the
[changelog](CHANGELOG.md).

## License

MIT
