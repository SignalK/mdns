# Contributing

Pull requests are welcome. This file describes what a pull request needs so that it can be merged
and released.

## Before you open a pull request

```
npm install
npm run format     # apply Prettier and ESLint fixes
npm run ci-lint    # what CI checks: ESLint, Prettier and the conformance overview
npm run test:ci    # build, typecheck and run the tests that need no real network
```

`npm test` also runs the tests that advertise and browse on your network.

## Pull request titles and commits

Pull request titles and commit messages follow the
[Angular convention](https://github.com/angular/angular/blob/main/contributing-docs/commit-message-guidelines.md)
of [Conventional Commits](https://www.conventionalcommits.org/):

```
<type>(<scope>): <subject>
```

- **type** is one of `feat`, `fix`, `perf`, `revert`, `docs`, `test`, `refactor`, `style`, `ci`,
  `build` or `chore`.
- **scope** is optional and names the part that changes, for example `fix(probing): ...`.
- **subject** says what the change does for a user of the library, in the imperative, lowercase,
  without a full stop at the end: `fix: keep the timeout of a restarted query`, not
  `Fixed query timeout.`

Pull requests are squash-merged, so the title becomes the commit on `main`. That line decides three
things:

| Title                                                                                       | Label             | Release notes    | Release |
| ------------------------------------------------------------------------------------------- | ----------------- | ---------------- | ------- |
| `feat: ...`                                                                                 | `enhancement`     | Features         | minor   |
| `perf: ...`                                                                                 | `enhancement`     | Features         | patch   |
| `fix: ...`, `revert: ...`                                                                   | `bug`             | Fixes            | patch   |
| `build(deps): ...`                                                                          | `dependencies`    | Dependencies     | patch   |
| `docs: ...`, other `build` changes                                                          | none              | Other            | none    |
| `test: ...`, `refactor: ...`, `style: ...`, `ci: ...`, `chore: ...`, `build(deps-dev): ...` | `skip-changelog`  | left out         | none    |
| `!` before the colon: `feat!: ...`, `fix(query)!: ...`                                      | `breaking-change` | Breaking changes | major   |

Mark a breaking change with `!` in the title. label-by-title reads the title and the description,
release-please only the squash commit on `main`, whose body is made from the branch's commit
messages. A `BREAKING CHANGE:` line only in the description sets the label but does not make the
release a major one; one only in a commit message makes it a major one without the label. The `!`
in the title does both.

Title a revert `revert: <subject>`: release-please skips GitHub's own `Revert "..."` title, so such
a pull request would not start a release.

The label is set from the title by `.github/workflows/label-by-title.yml` whenever the title or
description changes, and `.github/release.yml` sorts the release notes by it. A title that does not
follow the convention gets no label, lands under Other and does not start a release.

The `pr-title` check fails a pull request whose title does not follow this convention, and a pull
request cannot be merged while it fails. CodeRabbit also checks that the type fits the change.

Changes that ship nothing to a user of the library are not released on their own: they go out with
the next release.

Commits inside a pull request follow the same convention, with the type of the pull request they
belong to: a `fix` pull request holds no `feat` commit. The title becomes the commit's subject on
`main` and the commit messages its body, and a branch merged without squashing would put every
commit in front of release-please.

## One change per pull request

Each pull request does one thing, so that it is one line in the release notes. A fix found while
working on something else goes in a pull request of its own.

## Releases

release-please keeps a `chore: release X.Y.Z` pull request open with the notes of everything merged
since the last release. Merging it tags the release and publishes it to npm. Do not change the
version in `package.json` by hand.
