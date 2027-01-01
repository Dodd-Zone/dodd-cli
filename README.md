<div align="center">

<picture>
  <source media="(max-width: 640px)" srcset="docs/assets/banner-phone-dark.svg">
  <img src="docs/assets/banner-dark.svg" width="100%" alt="Dodd CLI. Install a core release, create a local workspace and launch the dashboard.">
</picture>

<p>
  <a href="https://dodd.zone/"><b>Website</b></a> ·
  <a href="#quick-start"><b>Setup</b></a> ·
  <a href="https://github.com/Dodd-Zone/dodd/blob/main/docs/setup.md"><b>Docs</b></a> ·
  <a href="https://github.com/Dodd-Zone/dodd/releases"><b>Releases</b></a> ·
  <a href="CHANGELOG.md"><b>Changelog</b></a>
</p>

</div>

`dodd setup` downloads a prebuilt release of the [Dodd core](https://github.com/Dodd-Zone/dodd)
for your platform, verifies it, installs it alongside any existing releases, and hands
over to the core’s own setup. Commands such as `dodd start` and `dodd update` run the installed core.

<table>
  <tr>
    <td width="33%" valign="top"><img src="docs/assets/icons/shield.svg" width="40" alt=""><br><b>Verified first</b><br><sub>Online setup checks the release tag, SHA-256 sums and manifest. It checks the build attestation, too: with a signed-in GitHub CLI its signature, else GitHub’s public list.</sub></td>
    <td width="33%" valign="top"><img src="docs/assets/icons/download.svg" width="40" alt=""><br><b>No build, no pnpm</b><br><sub>Install the prebuilt core with Node.js. Packs and project folders need Git.</sub></td>
    <td width="33%" valign="top"><img src="docs/assets/icons/undo.svg" width="40" alt=""><br><b>Side by side</b><br><sub>Each release gets its own folder. Update switches to the new release and rollback can restore the previous one.</sub></td>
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
[Troubleshooting](#troubleshooting) ·
[Contributing](#contributing-and-releasing)

## Quick start

> [!IMPORTANT]
> You need **Node.js 24 or newer**. Install Git too: packs and project folders need it.
> Releases exist for Windows x64, Linux x64 and macOS (tested on clean Macs at GitHub; no reports
> of daily use yet). Macs with Intel need a Dodd release after 0.66.3 that has a build for them.
> On other systems, install the core from source (see its README).

```bash
npx @dodd-zone/dodd@latest setup
```

Run `npx @dodd-zone/dodd@latest start` to start the dashboard again.

> [!TIP]
> `npx` runs the installer without installing it. Install the package globally
> (`npm install -g @dodd-zone/dodd`) to type `dodd` in any terminal afterwards.

> [!TIP]
> You don't have to start your agent in the workspace. Run `dodd sync claude-code --attach`,
> `dodd sync codex --attach` or `dodd sync antigravity` once, and it reaches Dodd from any
> folder while Dodd runs. [What works in which agent](https://dodd.zone/download/#anywhere).

> [!NOTE]
> `dodd update` and `dodd rollback` are the core's commands. Each core version lives in
> its own folder under `~/dodd/versions/`, and the previous one stays there, so a
> rollback has something to go back to. `dodd rollback` previews the change. Stop the
> dashboard and run `dodd rollback --yes` to apply it, then `dodd start`.

<details>
<summary><b>Options of <code>dodd setup</code></b></summary>

| Option | What it does |
| --- | --- |
| `--org <folder>` | The org folder to install into (default `~/dodd`). Also accepted before the command: `dodd --org <folder> setup`. |
| `--yes`, `-y` | No questions. A folder that exists and holds something other than Dodd is refused unless you named it with `--org`. |
| `--tag vX.Y.Z` | Install that core release instead of the latest. |
| `--from <folder>` | Offline: install from a folder holding the tarball, its `.dodd-release.json` and `SHA256SUMS`. |
| `--help`, `-h` | Print the options; nothing is installed. |
| `--ws <folder>`, `--name <name>`, `--packs <id,...\|none>`, `--sync <...\|all\|none>`, `--git`, `--no-git`, `--no-start` | Passed on to the core's own setup. |
| `-- <options>` | Passed on as they are, for an option only a newer core knows. A word without an option in front is refused here too. |

An option or word that `dodd setup` doesn't know stops it before it does anything: it names it,
prints the options and ends with exit code 2.

</details>

## How it works

<picture>
  <source media="(max-width: 640px)" srcset="docs/assets/setup-compact-dark.svg">
  <img src="docs/assets/setup-dark.svg" width="100%" alt="Install a core release, create a local workspace and launch the dashboard.">
</picture>

## What `dodd setup` does

1. Checks Node and the platform, and says so when Git is missing.
2. Picks the org folder: `~/dodd`, or the one you give with `--org <folder>`. If the
   folder exists and holds something other than Dodd, it asks first (with `--yes` it
   refuses, unless you named the folder with `--org`). A folder left by a setup that
   failed counts as Dodd's, so running setup again just works.
3. Downloads this platform's core release from GitHub Releases and verifies it (below).
4. Installs it alongside other core releases:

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
   integrations, and starts the dashboard.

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
`<org>/dev/dodd`), else the workspace recorded for the org, else `<org>/dodd`. The CLI recognizes a workspace by
`dodd.config.yaml`. Migrate any `jarvis.config.yaml` before upgrading. Setup and
forwarding clear inherited `DODD_HOME` and `DODD_CORE` before setting the selected
paths. They also clear `JARVIS_HOME` because older cores such as v0.61.1 still
honor it. A `--ws` you type still wins inside the core.

Before it runs an installed release, `dodd` checks that `<org>/dodd-core` points into
`<org>/versions/`, that `versions/state.json` names that version as current, and that
the release folder holds its install receipt. A git checkout of the core runs only
when you name its org with `--org`.

</details>

## How the download is verified

Nothing is extracted or run before these checks pass: the tag is on `main`, every file
matches `SHA256SUMS` and the release manifest. The build attestation, GitHub's record that
the core's own release workflow built the tarball, is checked as far as this PC can.

> [!NOTE]
> Only the [GitHub CLI](https://cli.github.com), signed in, checks the attestation's
> signature. Without it, setup asks GitHub's public list and records `listed`: that finds a
> file somebody exchanged, but it trusts GitHub's answer. A list in a form setup doesn't know
> is recorded as `not-checked`, and the install goes on. A failed check or no answer stops it.

<details>
<summary><b>Every check, in order</b></summary>

1. The release comes from the GitHub Releases API of `Dodd-Zone/dodd`, and its tag
   names a commit on `main` (GitHub's compare API). A tag off `main` is refused.
2. The tarball and the release manifest (`dodd-release.json`) hash to their lines in
   the release's `SHA256SUMS`, and to the digests GitHub reports for the assets.
3. The manifest names this repository, version, commit and platform.
4. When the GitHub CLI is installed (found on PATH only) and signed in,
   `gh attestation verify` checks that the tarball was built by the core's release
   workflow at that tag. Without `gh`, GitHub's public list of attestations must name
   the tarball, that workflow, the tag and its commit; this is recorded as `listed`. An
   entry in a form setup doesn't know is `not-checked`, and the install goes on. No entry,
   another build or no answer stops it.
5. The tarball is unpacked in memory with a size limit taken from the manifest, read
   by a strict tar reader (octal fields, checksums, end marker, no links, no paths
   that leave the folder, no duplicates or names that differ only in case or Unicode
   form, no `:`), and must hold exactly the files the manifest lists.
6. The extracted files are hashed again against the manifest; only then is the
   receipt written and the `dodd-core` link set.

With `--from`, steps 1 and 4 cannot run and the receipt says so
(`not-checked-offline`). The checks are a copy of the core's
`ops/scripts/lib/release-fetch.mjs`; a test compares the copy with the core commit
it was taken from.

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

## Troubleshooting

<details>
<summary><b>Common messages and what to do</b></summary>

| Message | What to do |
| --- | --- |
| `Dodd needs Node 24 or newer` | Install Node 24 or newer from [nodejs.org](https://nodejs.org). |
| `There is no Dodd release for <platform>` | Install the core from source (see its README). |
| `release ... has no dodd-core-...tar.gz` | That release has no build for your system, and neither has an older one you could take. Install the core from source (see its README). |
| `... exists and is not a Dodd org folder` | Pick another folder with `--org <folder>`, or name this one with `--org` to use it. |
| `GitHub's API rate limit was reached` | Sign in with `gh auth login` or set `GH_TOKEN`, wait for the reset, or install from downloaded files with `--from <folder>`. |
| `... is in use by another dodd run` | Another setup is running for that org. Wait for it, or delete the lock file the message names if none runs. |
| `No Dodd org is recorded in ~/.dodd/installs.json` | Run `dodd setup` first, or pass `--org <folder>`. |
| `... is a git checkout, not an installed release` | Run it with `--org <folder>` if you trust that checkout. |
| `unexpected error: ...` | Run again with `DODD_DEBUG=1` for the stack, and open an issue. |

To stop a command that is running, press <kbd>Ctrl</kbd>+<kbd>C</kbd>: it goes to the core.

</details>

## Contributing and releasing

See the [contributing guide](CONTRIBUTING.md). Changes are listed in the
[changelog](CHANGELOG.md).

## License

MIT. See [LICENSE](LICENSE).

---

<p align="center">
  <sub><a href="https://dodd.zone">dodd.zone</a> · MIT License · Dodd works with Claude Code, Codex and Antigravity</sub>
</p>
