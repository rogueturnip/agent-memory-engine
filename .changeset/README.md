# Changesets

Every pull request that changes what the package does carries a changeset: run `bunx changeset`,
choose the bump (patch, minor or major), and write the release note a host will read. CI asks for
one when `src/`, `skills/` or the package's dependencies change.

Nobody edits `version` in `package.json` or `CHANGELOG.md` by hand. On `main`, the release
workflow keeps a "Version packages" pull request open; merging it writes the version and the
CHANGELOG, tags the release, creates the GitHub Release from the notes, and stages the npm
publish. It goes public when a maintainer approves it with 2FA: `npm stage list`, then
`npm stage approve <stage-id>`.
