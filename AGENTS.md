# Agent guide

Guidance for AI coding agents working in this repository. [CONTRIBUTING.md](CONTRIBUTING.md) is the
contributor guide; everything in it applies here too.

## Pull request titles and commits

- Pull request titles and commit messages use the Angular style of Conventional Commits:
  `<type>(<scope>): <subject>`, with the scope optional. Types: `feat`, `fix`, `perf`, `revert`,
  `docs`, `test`, `refactor`, `style`, `ci`, `build`, `chore`.
- The subject is imperative, lowercase, without a full stop, and says what changes for a user of the
  library: `fix: keep the timeout of a restarted query`.
- The title sets the pull request's label (`.github/workflows/label-by-title.yml`), its place in the
  release notes (`.github/release.yml`) and the next version (release-please), because pull requests
  are squash-merged. A title outside the convention gets no label, releases nothing and fails the required `pr-title` check. The table in
  CONTRIBUTING.md lists what each type does.
- Every commit in a branch carries the type of its pull request: no `feat` commit in a `fix` pull
  request.
- Mark a breaking change with `!` before the colon (`feat!: ...`, `fix(query)!: ...`). A
  `BREAKING CHANGE:` line only in the description sets the label but does not reach release-please;
  one only in a commit message reaches the squash body and makes a major release without the label.
- Title a revert `revert: <subject>`, not GitHub's `Revert "..."`, which release-please skips.
- One logical change per pull request. Never change the version in `package.json`.

## Before every commit

- `npm run format`, then `npm run ci-lint` and `npm run test:ci`.
