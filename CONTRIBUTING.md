# Contributing

The general guide for Dodd-Zone repositories is in
[Dodd-Zone/.github](https://github.com/Dodd-Zone/.github/blob/main/CONTRIBUTING.md).
For this package:

- Pull requests go into `stage`; `main` takes releases only.
- No dependencies, not even for development: the code and the tests use Node's
  built-ins (`node:test`). `npm run lint` checks this.
- `npm test` runs every test without network access. To also check that the verifier
  copy in `src/verify/` still matches the core, point `DODD_CORE_DIR` at a checkout of
  [Dodd-Zone/dodd](https://github.com/Dodd-Zone/dodd) (CI uses the commit named in `ci.yml`):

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
3. Publishing the release starts the `publish` workflow (the tag push alone does not).
   It tests the tag and runs `npm publish --provenance` through npm trusted publishing,
   after the `npm` environment's approval. No npm token exists or is needed. npmjs is
   published only this way. A pre-release version goes to `next`; a version older than
   the current `latest` (a backport) goes to `backport` (`backport-next` for an older
   pre-release), so `latest` and `next` never move back. The tag is chosen after the
   approval, right before publishing.
4. Publish releases by hand or with your own `gh`: a release created with the workflow's
   `GITHUB_TOKEN` starts no workflow, and a tag pushed without a release publishes nothing.
5. Approve the next release only after the previous publish run is green. No further wait
   is needed: the run reads the current tags from
   [the registry's dist-tags endpoint](https://registry.npmjs.org/-/package/@dodd-zone%2fdodd/dist-tags),
   not from `npm view` (whose data can be up to 5 minutes old), and after publishing it
   waits until that endpoint shows the new tag.
6. A re-run of a red publish can go green without polling: it finds the version on npm and
   stops there. After one, check that the endpoint above shows the version under its tag
   before you approve another release.
