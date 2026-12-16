# Changelog

## Unreleased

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
  a git checkout only when named with `--org`. The forwarded command gets the org's workspace
  (`DODD_HOME` set to it, `JARVIS_HOME` removed), so a `DODD_HOME` left in the shell
  cannot point it at another org.
- Published from GitHub Actions with npm trusted publishing and provenance.

## 0.0.2

- Placeholder that reserved the name.
