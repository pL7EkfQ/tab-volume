#!/usr/bin/env bash
# Publish the current state of `main` to the public repo as ONE squashed commit.
#
#   scripts/release.sh v1.2.0
#
# - Private history and branches stay on `origin` (private repo).
# - The local `release` branch tracks `public/main` and shares no history with `main`.
# - Only `release` (as public `main`) and the given tag are pushed to `public`.
set -euo pipefail

VERSION="${1:-}"
if [[ ! "$VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "usage: scripts/release.sh vX.Y.Z" >&2
  exit 1
fi

cd "$(git rev-parse --show-toplevel)"

[[ "$(git branch --show-current)" == "main" ]] || { echo "Run this from the main branch." >&2; exit 1; }
[[ -z "$(git status --porcelain)" ]] || { echo "Working tree is not clean. Commit or stash first." >&2; exit 1; }
git remote get-url public >/dev/null 2>&1 || { echo "No 'public' remote." >&2; exit 1; }
if git rev-parse -q --verify "refs/tags/$VERSION" >/dev/null; then
  echo "Tag $VERSION already exists." >&2
  exit 1
fi

trap 'git checkout -q -f main' EXIT

git fetch -q public

if git rev-parse -q --verify refs/heads/release >/dev/null; then
  git checkout -q release
  if git rev-parse -q --verify refs/remotes/public/main >/dev/null; then
    git merge -q --ff-only public/main
  fi
elif git rev-parse -q --verify refs/remotes/public/main >/dev/null; then
  git checkout -q -b release public/main
else
  git checkout -q --orphan release
fi

# Make the release tree exactly match main's tree (adds, changes and deletions).
git read-tree -u --reset main

if git rev-parse -q --verify HEAD >/dev/null && git diff --cached --quiet; then
  echo "Nothing changed since the last release." >&2
  exit 1
fi

git commit -q -m "Release $VERSION"
git tag -a "$VERSION" -m "Release $VERSION"

git push public "refs/heads/release:refs/heads/main" "refs/tags/$VERSION"

echo "Published $VERSION to $(git remote get-url public)"
