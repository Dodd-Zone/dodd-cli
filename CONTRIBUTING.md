# Contributing

The general guide for Dodd-Zone repositories is in
[Dodd-Zone/.github](https://github.com/Dodd-Zone/.github/blob/main/CONTRIBUTING.md).
For this package:

- Pull requests go into `stage`; `main` takes releases only.
- No dependencies, not even for development: the code and the tests use Node's
  built-ins (`node:test`). `npm run lint` checks this.
- `npm test` runs every test without network access. To also check that the verifier
  copy in `src/verify/` still matches the core, point `DODD_CORE_DIR` at a checkout of
  [Dodd-Zone/dodd](https://github.com/Dodd-Zone/dodd) (CI uses its `stage`):

  ```bash
  DODD_CORE_DIR=../dodd npm test
  ```

- `src/verify/` is the core's code. Change it in the core first, then copy it here,
  and move the core commit CI checks out (`ci.yml`) to the one you copied from.
- `install-smoke.yml` installs the published package for real (weekly, or **Actions ›
  install-smoke › Run workflow**) on Linux, macOS and Windows; it changes nothing outside
  the runner.
- Add a line to `CHANGELOG.md` under "Unreleased".

## Releasing (maintainers)

1. Merge `stage` into `main` with the version in `package.json` and the changelog set.
2. Tag `main` as `v<version>` and publish a GitHub release for it.
3. The `publish` workflow tests the tag and runs `npm publish --provenance` through
   npm trusted publishing, after the `npm` environment's approval. No npm token exists
   or is needed. npmjs is published only this way, from the tag push or the release.
4. The same run then mirrors the version to GitHub Packages (`npm.pkg.github.com`) with
   the workflow token. That copy carries no npm provenance. An older version than the
   one GitHub Packages calls `latest` goes under the `backfill` dist-tag instead.

To put an existing release on GitHub Packages afterwards (a backfill), run
**Actions › publish › Run workflow** with "Use workflow from" left on `main` and the tag,
e.g. `v0.1.0`. The run checks that the tag equals that commit's `package.json` version
and is on `main`, and refuses a version npmjs does not have yet: a dispatch never
publishes to npmjs.
