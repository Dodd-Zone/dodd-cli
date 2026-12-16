<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg">
  <img alt="Dōdd @dodd-zone/dodd: the installer, a verified core release set up without Git or pnpm. Install with npx @dodd-zone/dodd@latest setup." src="docs/assets/banner-light.svg" width="100%">
</picture>

<p align="center">
  <a href="https://github.com/Dodd-Zone/dodd-cli/actions/workflows/ci.yml?query=branch%3Amain"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/Dodd-Zone/dodd-cli/ci.yml?branch=main&style=flat-square&label=CI"></a>
  <a href="https://github.com/Dodd-Zone/dodd-cli/actions/workflows/publish.yml"><img alt="Publish" src="https://img.shields.io/github/actions/workflow/status/Dodd-Zone/dodd-cli/publish.yml?style=flat-square&label=publish"></a>
  <a href="https://www.npmjs.com/package/@dodd-zone/dodd"><img alt="npm" src="https://img.shields.io/npm/v/@dodd-zone/dodd?style=flat-square&logo=npm"></a>
  <a href="https://github.com/Dodd-Zone/dodd-cli/pkgs/npm/dodd"><img alt="GitHub Packages" src="https://img.shields.io/badge/GitHub%20Packages-%40dodd--zone%2Fdodd-24292f?style=flat-square&logo=github"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/Dodd-Zone/dodd-cli?style=flat-square"></a>
  <a href="https://nodejs.org"><img alt="Node" src="https://img.shields.io/node/v/@dodd-zone/dodd?style=flat-square"></a>
</p>

<p align="center">
  <a href="https://dodd.zone"><b>Website</b></a> ·
  <a href="#quick-start"><b>Install</b></a> ·
  <a href="https://github.com/Dodd-Zone/dodd"><b>Core</b></a> ·
  <a href="https://github.com/Dodd-Zone/dodd/releases"><b>Releases</b></a> ·
  <a href="CHANGELOG.md"><b>Changelog</b></a>
</p>

`dodd setup` downloads a prebuilt release of the [Dōdd core](https://github.com/Dodd-Zone/dodd)
for your platform, verifies it, installs it side by side with earlier versions, and hands
over to the core's own setup. Every other `dodd` command runs the installed core.

<p align="center">
  <img alt="Output of npx @dodd-zone/dodd@latest setup --yes on Windows: looking up the latest release, verified dodd-core-0.61.0-win32-x64.tar.gz (SHA-256 ok, on main: verified, attestation: verified), extracting 17566 files, linking dodd-core to versions/dodd-core@0.61.0, installed, handing over to the core setup." src="docs/assets/setup-terminal.svg" width="100%">
  <sub>A real run on Windows with the GitHub CLI signed in; only the user folder is shortened.</sub>
</p>

<table>
  <tr>
    <td width="33%" valign="top"><img src="docs/assets/icons/shield.svg" width="40" alt=""><br><b>Verified first</b><br><sub>Tag on <code>main</code>, SHA-256 sums, the release manifest and the build attestation are checked before anything is extracted.</sub></td>
    <td width="33%" valign="top"><img src="docs/assets/icons/download.svg" width="40" alt=""><br><b>No Git, no pnpm</b><br><sub>A prebuilt release for Windows x64, Linux x64 or macOS on Apple silicon. You need only Node.</sub></td>
    <td width="33%" valign="top"><img src="docs/assets/icons/undo.svg" width="40" alt=""><br><b>Side by side</b><br><sub>Each version gets its own folder, so <code>dodd update</code> and <code>dodd rollback</code> never touch a running copy.</sub></td>
  </tr>
  <tr>
    <td valign="top"><img src="docs/assets/icons/terminal.svg" width="40" alt=""><br><b>One command</b><br><sub><code>dodd</code> runs the core for the right org and workspace, whatever your shell says.</sub></td>
    <td valign="top"><img src="docs/assets/icons/lock.svg" width="40" alt=""><br><b>Hostile archives refused</b><br><sub>A strict tar reader: no links, no paths that leave the folder, no case or Unicode clashes.</sub></td>
    <td valign="top"><img src="docs/assets/icons/box.svg" width="40" alt=""><br><b>Zero dependencies</b><br><sub>Node's built-ins only, published from GitHub Actions with npm provenance.</sub></td>
  </tr>
</table>

**Contents:** [Quick start](#quick-start) · [How it works](#how-it-works) ·
[What `dodd setup` does](#what-dodd-setup-does) · [Every other command](#every-other-command) ·
[How the download is verified](#how-the-download-is-verified) ·
[Also on GitHub Packages](#also-on-github-packages) · [Troubleshooting](#troubleshooting) ·
[Contributing](#contributing-and-releasing)

## Quick start

> [!IMPORTANT]
> You need **Node 24 or newer**. Releases exist for Windows x64, Linux x64 and macOS on
> Apple silicon (macOS is not yet tested on a real Mac). On other systems, install the
> core from source (see its README).

```bash
npx @dodd-zone/dodd@latest setup   # install the core into ~/dodd and set it up
npm install -g @dodd-zone/dodd     # optional: the `dodd` command on your PATH
dodd start                         # start the dashboard
dodd update                        # move to a newer core release
dodd rollback                      # go back to the previous one
```

> [!TIP]
> `npx` runs the installer without installing it. Install the package globally
> (`npm install -g @dodd-zone/dodd`) to type `dodd` in any terminal afterwards.

> [!NOTE]
> `dodd update` and `dodd rollback` are the core's commands. Each core version lives in
> its own folder under `~/dodd/versions/`, and the previous one stays there, so a
> rollback has something to go back to.

<details>
<summary><b>Options of <code>dodd setup</code></b></summary>

| Option | What it does |
| --- | --- |
| `--org <folder>` | The org folder to install into (default `~/dodd`). Also accepted before the command: `dodd --org <folder> setup`. |
| `--yes`, `-y` | No questions. A folder that exists and holds something other than Dōdd is refused unless you named it with `--org`. |
| `--tag vX.Y.Z` | Install that core release instead of the latest. |
| `--from <folder>` | Offline: install from a folder holding the tarball, its `.dodd-release.json` and `SHA256SUMS`. |

Anything else is passed to the core's own setup.

</details>

## How it works

```mermaid
flowchart LR
  A["npx @dodd-zone/dodd setup"] --> B["GitHub release of Dodd-Zone/dodd<br/>tarball · SHA256SUMS · attestation"]
  B --> C["verify<br/>tag on main · SHA-256 · manifest · attestation"]
  C --> D["~/dodd/versions/dodd-core@X<br/>+ workspace (core setup)"]
  D --> E["dodd start"]
```

## What `dodd setup` does

1. Checks Node and the platform.
2. Picks the org folder: `~/dodd`, or the one you give with `--org <folder>`. If the
   folder exists and holds something other than Dōdd, it asks first (with `--yes` it
   refuses, unless you named the folder with `--org`). A folder left by a setup that
   failed counts as Dōdd's, so running setup again just works.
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

## Every other command

`dodd <command>` runs the core's command line, `<org>/dodd-core/ops/scripts/dodd.mjs`,
for example `dodd start`, `dodd open`, `dodd update`, `dodd rollback`, `dodd doctor`.

<details>
<summary><b>Which org, which workspace</b></summary>

The org is the one given with `--org`, else the org recorded in `~/.dodd/installs.json`
that holds the folder you are in, else the last one `setup` recorded. A `dodd-core`
folder that merely sits above you (in a cloned repository, or one someone created at
the top of a drive) is never run on its own.

The command runs on that org's core (`DODD_CORE`) and workspace (`DODD_HOME`): the
folder you are in when it is a workspace inside the org (such as the staging workspace
`<org>/dev/dodd`), else the workspace recorded for the org, else `<org>/dodd`. Values of
`DODD_HOME`, `JARVIS_HOME` and `DODD_CORE` left in your shell are replaced, so `--org`
wins over them; a `--ws` you type still wins inside the core.

Before it runs an installed release, `dodd` checks that `<org>/dodd-core` points into
`<org>/versions/`, that `versions/state.json` names that version as current, and that
the release folder holds its install receipt. A git checkout of the core runs only
when you name its org with `--org`.

</details>

## How the download is verified

Nothing is extracted or run before these checks pass: the tag is on `main`, every file
matches `SHA256SUMS` and the release manifest, and, when the GitHub CLI can check it,
the build attestation.

> [!NOTE]
> The attestation check is advisory: without the [GitHub CLI](https://cli.github.com)
> (or signed out) it is recorded as `not-checked` and the install goes on. A failed
> check stops it.

<details>
<summary><b>Every check, in order</b></summary>

1. The release comes from the GitHub Releases API of `Dodd-Zone/dodd`, and its tag
   names a commit on `main` (GitHub's compare API). A tag off `main` is refused.
2. The tarball and the release manifest (`dodd-release.json`) hash to their lines in
   the release's `SHA256SUMS`, and to the digests GitHub reports for the assets.
3. The manifest names this repository, version, commit and platform.
4. When the GitHub CLI is installed (found on PATH only) and signed in,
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

</details>

<details>
<summary><b>Check a release by hand</b></summary>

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

</details>

## Also on GitHub Packages

The same versions are published to GitHub Packages, so the package shows on this
repository. npmjs stays the recommended source: `npx @dodd-zone/dodd@latest setup`.

> [!WARNING]
> GitHub's npm registry needs a token with `read:packages` even for public packages,
> and the versions published there carry no npm provenance; the npmjs ones do.

<details>
<summary><b>Install from GitHub Packages</b></summary>

In your `~/.npmrc` (or a project's `.npmrc`):

```ini
@dodd-zone:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

Then `npx @dodd-zone/dodd@latest setup` works as above.

</details>

## Troubleshooting

<details>
<summary><b>Common messages and what to do</b></summary>

| Message | What to do |
| --- | --- |
| `Dodd needs Node 24 or newer` | Install Node 24 or newer from [nodejs.org](https://nodejs.org). |
| `There is no Dodd release for <platform>` | Install the core from source (see its README). |
| `... exists and is not a Dodd org folder` | Pick another folder with `--org <folder>`, or name this one with `--org` to use it. |
| `GitHub's API rate limit was reached` | Sign in with `gh auth login` or set `GH_TOKEN`, wait for the reset, or install from downloaded files with `--from <folder>`. |
| `... is in use by another dodd run` | Another setup is running for that org. Wait for it, or delete the lock file the message names if none runs. |
| `This core has no setup step yet` (exit code 3) | The core is installed but older than the core's own setup; update the core, then run `dodd setup` again. |
| `No Dodd org is recorded in ~/.dodd/installs.json` | Run `dodd setup` first, or pass `--org <folder>`. |
| `... is a git checkout, not an installed release` | Run it with `--org <folder>` if you trust that checkout. |
| `unexpected error: ...` | Run again with `DODD_DEBUG=1` for the stack, and open an issue. |

To stop a command that is running, press <kbd>Ctrl</kbd>+<kbd>C</kbd>: it goes to the core.

</details>

## Contributing and releasing

See the [contributing guide](CONTRIBUTING.md). Changes are listed in the
[changelog](CHANGELOG.md).

## License

MIT. The banner draws its text as outlines of Inter and JetBrains Mono, and the terminal
image embeds JetBrains Mono; both fonts are under the SIL Open Font License
([texts](docs/assets/fonts/)).

---

<p align="center">
  <sub><a href="https://dodd.zone">dodd.zone</a> · MIT License · Dōdd works with Claude Code, Codex and Antigravity</sub>
</p>
