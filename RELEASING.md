# Releasing

Releases are written by [Changesets](https://github.com/changesets/changesets) and published by
GitHub Actions. Nobody edits `version` in `package.json` or `CHANGELOG.md` by hand, and nobody
publishes from a laptop.

## The short version

1. Every pull request that changes the package carries a changeset (`bunx changeset`).
2. Merging those into `main` keeps a pull request called **"Version packages"** up to date.
3. Merge **"Version packages"** when you want to release.
4. On the Release run that starts, click **Review deployments → npm → Approve and deploy**.
5. It publishes to npm, tags `v<version>`, and creates the GitHub Release with the notes.

## 1. Write a changeset with every change

In the branch, after the code:

```sh
bunx changeset
```

- Pick the bump. While the version is 0.x, **minor** (0.2.0 → 0.3.0) means new behaviour or a
  breaking change, and **patch** (0.2.0 → 0.2.1) means a fix.
- Write the note a host will read: what changed for them, and any migration they must run.
- Commit the new `.changeset/<name>.md` with the pull request.

CI's **changeset** check fails a pull request that changes `src/`, `skills/`, `tsdown.config.ts` or
`package.json` without one. Docs, evals, specs and CI changes need none.

A changeset can be edited until it is released: it is just a Markdown file.

## 2. The "Version packages" pull request

Each push to `main` with changesets waiting runs the **Release** workflow, which opens or updates
a pull request called **Version packages** (branch `changeset-release/main`). It:

- sets `version` in `package.json` to the next version;
- writes that version's section in `CHANGELOG.md`, each note linked to its pull request and
  author;
- deletes the changesets it used.

It updates itself as more pull requests merge, so several changes release together. Leave it
open until you want to release.

## 3. Release

1. Merge the **Version packages** pull request. Its CI passing is your check that the version
   and notes look right.
2. Open the **Release** run that the merge started: Actions → Release, or the commit's status on
   `main`.
3. The **publish** job shows **Waiting**, with **Review deployments**. Click it, tick **npm**,
   and **Approve and deploy**. You get an email or notification when it is waiting.
4. The job runs the full check and the packed-package check, then:
   - publishes to npm with provenance (trusted publishing, so no token is stored anywhere);
   - pushes the `v<version>` tag;
   - creates the GitHub Release with that version's CHANGELOG entry as its notes.
5. Check:
   - npm: <https://www.npmjs.com/package/@rogueturnip/agent-memory-engine> shows the new version;
   - GitHub: Releases shows it as Latest.

Not ready? Leave the run waiting, or **Reject** it. Nothing is published. The next push to `main`
starts a new run that waits again.

## One-time setup (to check or redo)

| Where | Setting |
|---|---|
| GitHub → Settings → Actions → General → Workflow permissions | **Allow GitHub Actions to create and approve pull requests**: on. Without it, the Version packages pull request can't be opened. |
| GitHub → Settings → Environments → **npm** | Required reviewer: the maintainer. Deployment branches: **main** only. |
| npmjs.com → the package → Settings → **Trusted Publisher** | GitHub Actions; repository `rogueturnip/agent-memory-engine`; workflow **`release.yml`**; environment **`npm`**; allowed to **publish** (not only stage publish). Needs your npm login, so a maintainer sets it. |

The trusted publisher names the workflow file and the environment, so don't rename
`release.yml` or the `npm` environment without updating it.

## When something goes wrong

| What you see | Why, and what to do |
|---|---|
| The changeset check fails on a pull request | It changes the package without a changeset. Run `bunx changeset`, commit, push. |
| The version job fails with "GitHub Actions is not permitted to create or approve pull requests" | The workflow-permissions setting above is off. Turn it on, then **Re-run failed jobs**. |
| The publish job fails with 403 or "not authorized" from npm | The trusted publisher doesn't match: the workflow file, the environment `npm`, or publish not allowed. Fix it on npmjs.com and re-run. |
| The publish job fails in the checks | The release is blocked by a failing test or build on `main`. Fix it in a pull request; the next push to `main` re-runs the release. |
| Published, but no tag or GitHub Release | Re-running won't help: once the version is on npm, the workflow has nothing to publish. Make them by hand: `git tag v<version> <commit> && git push origin v<version>`, then `gh release create v<version> --notes-file <that version's CHANGELOG section>`. |
| A release has a mistake | npm versions can't be replaced. Fix it in a pull request with a **patch** changeset and release again. |
