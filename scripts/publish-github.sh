#!/usr/bin/env bash
# Publishes main to the public GitHub repository, without the private notes.
#
#   scripts/publish-github.sh          dry run: build and check the public history, push nothing
#   scripts/publish-github.sh --push   the same, then push it to GitHub's main
#
# One-time setup: git config homewarden.githubUrl https://github.com/<owner>/HomeWarden.git
#
# The public history is main with .agents/mind/private/ removed from every commit. The rewrite
# keeps authors and dates, so it is deterministic and every publish fast-forwards the last one.
# Guards:
#   - only committed main is published: no working tree, other branches, tags or local refs,
#   - with --push, main must already be on the private remote (origin), the source of truth,
#   - no file under the private directory survives in any public commit,
#   - no line of the denylist appears in any public file or commit message,
#   - no private key or Anthropic API key appears anywhere,
#   - GitHub's main must be an ancestor of the new public main: never a force-push,
#   - a pre-push hook in this checkout blocks direct pushes to GitHub.
set -euo pipefail

PRIVATE_DIR=.agents/mind/private
DENYLIST=$PRIVATE_DIR/publish-denylist.txt
SECRET_RE='BEGIN [A-Z ]*PRIVATE KEY|sk-ant-[A-Za-z0-9_-]{16,}'

PUSH=false
case "${1:-}" in
  "") ;;
  --push) PUSH=true ;;
  *) echo "Usage: $0 [--push]" >&2; exit 2 ;;
esac

ROOT=$(git rev-parse --show-toplevel)
cd "$ROOT"
GITHUB_URL=${HW_GITHUB_URL:-$(git config --get homewarden.githubUrl || true)}
if [[ -z "$GITHUB_URL" ]]; then
  echo "Set the GitHub URL once: git config homewarden.githubUrl https://github.com/<owner>/HomeWarden.git" >&2
  exit 1
fi
[[ -f "$DENYLIST" ]] || { echo "Missing $DENYLIST" >&2; exit 1; }

# Block "git push <github-url>" from this checkout; this script pushes from a filtered copy.
HOOK=$(git rev-parse --git-path hooks/pre-push)
if ! cmp -s scripts/hooks/pre-push "$HOOK"; then
  if [[ -e "$HOOK" ]] && ! grep -q "publish-github.sh" "$HOOK"; then
    echo "!! $HOOK exists and is not HomeWarden's guard; add the GitHub check from scripts/hooks/pre-push to it." >&2
  else
    install -m 0755 scripts/hooks/pre-push "$HOOK"
    echo "==> Installed the pre-push guard"
  fi
fi

if [[ -n "$(git status --porcelain)" ]]; then
  echo "Note: uncommitted changes are not published; only committed main is."
fi
if $PUSH; then
  git fetch -q origin main
  ahead=$(git rev-list --count origin/main..main)
  if [[ "$ahead" != 0 ]]; then
    echo "!! main has $ahead commit(s) that are not on origin yet. Push to origin first." >&2
    exit 1
  fi
fi

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
grep -v -E '^[[:space:]]*(#|$)' "$DENYLIST" | tr -d '\r' >"$WORK/deny"

echo "==> Copying main"
git clone -q --no-local --single-branch --branch main --no-tags "$ROOT" "$WORK/repo"
cd "$WORK/repo"
git remote remove origin

echo "==> Removing $PRIVATE_DIR from every commit"
if ! FILTER_BRANCH_SQUELCH_WARNING=1 git filter-branch -f --prune-empty \
  --index-filter "git rm -r -q --cached --ignore-unmatch -- '$PRIVATE_DIR'" main >"$WORK/filter.log" 2>&1; then
  cat "$WORK/filter.log" >&2
  exit 1
fi

echo "==> Checking the public history"
fail=0
if git log main --format= --name-only | grep -q "^$PRIVATE_DIR/"; then
  echo "!! Files under $PRIVATE_DIR are still in the history." >&2
  fail=1
fi
for c in $(git rev-list main); do
  if hits=$(git grep -I -n -i -F -f "$WORK/deny" "$c" -- . 2>/dev/null); then
    echo "!! Denylisted text in commit ${c:0:10}:" >&2
    printf '%s\n' "$hits" | sed "s/^$c://" | head -10 >&2
    fail=1
  fi
  if hits=$(git grep -I -n -E "$SECRET_RE" "$c" -- . 2>/dev/null); then
    echo "!! Something that looks like a private key or API key in commit ${c:0:10}:" >&2
    printf '%s\n' "$hits" | sed "s/^$c://" | cut -c1-80 | head -10 >&2
    fail=1
  fi
done
if hits=$(git log main --format='%h %B' | grep -n -i -F -f "$WORK/deny"); then
  echo "!! Denylisted text in commit messages:" >&2
  printf '%s\n' "$hits" | head -10 >&2
  fail=1
fi
[[ $fail == 0 ]] || { echo "Nothing was pushed." >&2; exit 1; }

PUBLIC_HEAD=$(git rev-parse main)
echo "==> Public main: ${PUBLIC_HEAD:0:10}, $(git rev-list --count main) commits, $(git ls-tree -r --name-only main | wc -l | tr -d ' ') files"
git log --oneline -5 main

echo "==> Comparing with GitHub"
if remote_head=$(git ls-remote "$GITHUB_URL" refs/heads/main 2>"$WORK/remote.err"); then
  remote_head=${remote_head%%[[:space:]]*}
  if [[ -z "$remote_head" ]]; then
    echo "GitHub has no main yet: this is the first publish."
  elif [[ "$remote_head" == "$PUBLIC_HEAD" ]]; then
    echo "GitHub is already up to date."
    exit 0
  else
    git fetch -q "$GITHUB_URL" main
    if ! git merge-base --is-ancestor "$remote_head" main; then
      echo "!! GitHub's main (${remote_head:0:10}) is not part of the new public history. Refusing to force-push." >&2
      exit 1
    fi
    echo "Fast-forward: $(git rev-list --count "$remote_head"..main) new commit(s)."
  fi
elif $PUSH; then
  cat "$WORK/remote.err" >&2
  exit 1
else
  echo "Could not reach $GITHUB_URL (fine for a dry run before the repository exists)."
fi

if ! $PUSH; then
  echo "Dry run: nothing pushed. Run with --push to publish."
  exit 0
fi
git push "$GITHUB_URL" main:refs/heads/main
echo "==> Published ${PUBLIC_HEAD:0:10} to $GITHUB_URL"
