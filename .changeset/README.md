# Changesets

Every pull request that changes what the package does carries a changeset: run `bunx changeset`,
choose the bump (patch, minor or major), and write the release note a host will read. CI asks for
one when `src/`, `skills/` or the package's dependencies change.

Nobody edits `version` in `package.json` or `CHANGELOG.md` by hand. On `main`, the release
workflow keeps a "Version packages" pull request open with the next version and its notes.
Merging it starts the publish job, which waits for a maintainer to approve it in GitHub (the run's
"Review deployments" button; the "npm" environment). Once approved, it publishes to npm with
provenance, tags the release, and creates the GitHub Release from the CHANGELOG.

The whole flow, step by step, is in [RELEASING.md](../RELEASING.md).
