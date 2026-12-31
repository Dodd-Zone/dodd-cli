# Changelog

## 0.3.0

- `dodd setup` installs on Macs with Intel, when the Dodd release has a build for them (the
  first one after 0.66.3). For a release without one it says which systems that release has
  and points to the install from source.
- `dodd setup` works in the minutes after a new Dodd release: while that has no build for this system
  yet, it takes the newest release before it that has one, and says so.
- Without a signed-in GitHub CLI, `dodd setup` now asks GitHub's public list whether the downloaded file
  was built by Dodd's own release workflow, from this release's tag, and stops when the list
  names another build or none. The receipt says `listed`, because the signature isn't checked;
  with `gh` signed in it is checked as before. A list in a form that setup doesn't know is
  `not-checked`, and setup goes on. No answer from GitHub stops setup too, and the next run
  doesn't download the archive again. A connection to GitHub's API that breaks is asked again once.
- `dodd setup` tries again for a moment when another program holds the record of an earlier update.
- After a download that didn't pass its check, `dodd setup` says to run it again.
- When GitHub asks for a sign-in and `dodd setup` has none, it says so, instead of saying that
  GitHub refused a token.
- A half-written lock file that an interrupted run left no longer blocks `dodd setup` when the
  clock was set back since. A left-over lock also no longer stops it with an error when the
  folder for old locks belongs to another user.
- The README says how to use Dodd from any folder.
- The README says that Dodd is tested on clean Macs with Apple silicon.
- The README says what Git is needed for (packs and project folders), and that a test compares
  the download checks with the core commit they were copied from.
- The README writes the name Dodd without the line over the o.
- The copies of the core's code are those of core commit `f8f53db`.
- CI runs one Node version on each system for a pull request and all four mixes for a release;
  Dependabot proposes newer GitHub Actions once a month.

## 0.2.1

- `dodd setup` says before it installs anything when Git is missing, what needs it and where
  to get it. It still installs without Git.
- `dodd setup` no longer fails on Windows when a virus scanner holds a new file for a
  moment: moving the release folder into place is tried again for up to five seconds on EPERM,
  EBUSY and EACCES, and so are, for less time, the versions state and `installs.json`.
- `dodd setup` no longer has the exit code 3 for a core without a setup step: every release it can
  install has one.
- `dodd setup` with an option or word it doesn't know no longer installs: it names it, prints
  its help and ends with exit code 2, before it downloads, creates or asks anything. `--help`
  and `-h` print the help and do nothing else; until now `dodd setup --help` installed.
  An option that only a newer core knows goes after `--`. A `--sync` or `--name` value the
  core would refuse stops it the same way.

## 0.2.0

- **If your workspace still uses the old Jarvis names, rename them before you update.** With
  the dashboard stopped, rename `jarvis.config.yaml` to `dodd.config.yaml`, `.jarvis/` to
  `.dodd/`, `jarvis.module.yaml` to `dodd.module.yaml` and `JARVIS_*` settings to `DODD_*`.
  A folder with only `jarvis.config.yaml` is no longer selected: commands use the org's
  other workspace if there is one, or stop with `workspace-required`.
- The README has a new banner with the green and platinum logo, and a version of it for
  phones. Its pictures are dark only, like the app.
- `dodd setup` and forwarded commands clear inherited `DODD_HOME`, `DODD_CORE` and
  `JARVIS_HOME` before setting the chosen org's paths, so a stale shell value cannot
  point an older core (such as v0.61.1, which still honors `JARVIS_HOME`) at another
  workspace.
- CI runs lint and tests on Linux and Windows only; macOS stays in the weekly
  `install-smoke.yml` run.
- `publish.yml` runs once per release, when the GitHub release is published; the tag
  push no longer starts a second run. For 0.1.1 the release run did not yet see the
  version the tag-push run had just published, and queued a duplicate publish.
- A version older than the current `latest` (or `next`) is published under `backport`
  (`backport-next`) instead of moving the tag back. The tag is chosen after the approval,
  right before publishing, and the run then waits until npm shows the new version.
- `publish.yml` and `install-smoke.yml` use Node 26.
- `publish.yml` reads the current dist-tags from the registry's dist-tags endpoint instead
  of `npm view`, whose cached data could let a run started right after another move
  `latest` back.

## 0.1.1

- `publish.yml` now publishes only to npmjs, with provenance.
- The verifier is the core's `release-fetch.mjs` at `v0.61.0` (it adds `listReleases` and
  `verifyCached`). CI checks the verifier, locks and journal reader against core `2075784`.
- `dodd setup` stops if an update needs recovery and prints the recovery
  command for the affected workspace.
- `install-smoke.yml` (weekly and by hand) runs `npx @dodd-zone/dodd@latest setup --yes`
  and `dodd doctor` on Linux, macOS and Windows runners, publishing nothing.
- The README banner and icons come from the shared Dōdd README generator, like the
  other Dōdd repositories; README images moved to `docs/assets/`.
- The README has status badges, a quick start and folds for the details.

## 0.1.0

- `dodd setup`: installs the Dodd core release for this platform into an org folder
  (default `~/dodd`) without Git or pnpm. It verifies the release (tag on `main`,
  SHA-256 sums, manifest, `gh attestation verify` when `gh` is present), extracts it
  with a strict built-in tar reader, lays out `versions/dodd-core@X.Y.Z` with the
  `dodd-core` link, records the org in `~/.dodd/installs.json`, and hands over to the
  core's own setup. `--from <folder>` installs from downloaded files.
- `dodd <command>`: forwards to the core's command line for the org given with
  `--org`, the recorded org holding the current folder, or the last install. It runs
  an installed release only when its link, `state.json` and install receipt agree, and
  a git checkout only when named with `--org`. The forwarded command runs on the org's core
  (`DODD_CORE`) and workspace (`DODD_HOME`): the current folder when it is a workspace
  inside the org (staging, a second workspace), else the recorded one, else
  `<org>/dodd`. Values of `DODD_HOME`, `JARVIS_HOME` and `DODD_CORE` left in the shell
  are replaced; a `--ws` typed by hand still wins.
- Published from GitHub Actions with npm trusted publishing and provenance.

## 0.0.2

- Placeholder that reserved the name.
