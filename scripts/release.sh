#!/bin/sh
# Release helper for liveplay — validates, runs the gate and creates the local
# immutable version tag. It never pushes and never publishes anything.
#
# GitHub Actions is disabled and is not a release/deploy path. Publication is
# the hub pipeline's job (nrv pipeline run / hub API): an exact release tag
# v$VERSION (stable or -beta.N prerelease) publishes only the immutable version
# tag; a stable release promotes `latest` in a separate step only after smoke
# passes. This script prepares that local tag and prints the pipeline next step.
#
# Usage:
#   scripts/release.sh              dry-run: validate + gate + show the commands
#   scripts/release.sh --tag        create the annotated local tag v$VERSION
#   scripts/release.sh --push       legacy alias for --tag (never pushes)
#   scripts/release.sh --skip-gate  trust the tree (the gate already ran)
#   scripts/release.sh --help
#
# Environment:
#   REPO_ROOT  directory with VERSION/CONTRACT/scripts (default: this script's parent)
#   GATE       gate to run (default: $REPO_ROOT/scripts/gate.sh); tests point it at /bin/true
#
# Idempotent: an existing tag on HEAD is reported and left alone; an existing
# tag on a *different* commit is an error, because a released tag is a promise
# and moving it would silently change what the image tag means.
set -eu

usage() {
    sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'
}

create_tag=0
gate=1
for arg in "$@"; do
    case "$arg" in
        --tag) create_tag=1 ;;
        --push) create_tag=1; note_legacy_push=1 ;;
        --skip-gate|--no-gate) gate=0 ;;
        -h|--help) usage; exit 0 ;;
        *) printf 'release: unknown argument %s (see --help)\n' "$arg" >&2; exit 2 ;;
    esac
done

die() { printf 'release: %s\n' "$*" >&2; exit 1; }
note() { printf 'release: %s\n' "$*" >&2; }

root="${REPO_ROOT:-$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)}"
[ -d "$root" ] || die "REPO_ROOT does not exist: $root"
cd "$root"

# ------------------------------------------------------------------ versions
[ -f VERSION ] || die "VERSION not found in $root"
[ -f CONTRACT ] || die "CONTRACT not found in $root"
version="$(tr -d '[:space:]' < VERSION)"
contract="$(tr -d '[:space:]' < CONTRACT)"
printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-beta\.[0-9]+)?$' \
    || die "VERSION must be X.Y.Z or X.Y.Z-beta.N, got '$version'"
printf '%s' "$contract" | grep -Eq '^[0-9]+$' \
    || die "CONTRACT must be an integer, got '$contract'"
[ "$contract" -ge 1 ] || die "CONTRACT must be >= 1, got '$contract'"
tag="v$version"
channel=stable
case "$version" in *-beta.*) channel=prerelease ;; esac

# ---------------------------------------------------------------- the gate
if [ "$gate" -eq 1 ]; then
    gate_bin="${GATE:-$root/scripts/gate.sh}"
    [ -f "$gate_bin" ] || die "gate not found: $gate_bin"
    note "running the gate: $gate_bin"
    case "$gate_bin" in
        *.sh) sh "$gate_bin" ;;
        *) "$gate_bin" ;;
    esac
else
    note "gate skipped (--skip-gate)"
fi

# ------------------------------------------------------------------- git
git rev-parse --git-dir >/dev/null 2>&1 || die "$root is not a git repository"
head_sha="$(git rev-parse HEAD)"
head_short="$(git rev-parse --short=7 HEAD)"

# The tag points at HEAD, so uncommitted work would not be in the image. On a
# real release that is fatal; a dry run only warns (it writes nothing anyway).
if [ -n "$(git status --porcelain)" ]; then
    if [ "$create_tag" -eq 1 ]; then
        die "working tree has uncommitted changes — they would not be in $tag; commit or stash first"
    fi
    note "warning: working tree has uncommitted changes; they are not part of $tag"
fi

create=1
if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
    existing="$(git rev-parse "refs/tags/$tag^{commit}")"
    if [ "$existing" = "$head_sha" ]; then
        create=0
        note "tag $tag already exists on HEAD ($head_short) — nothing to create"
    else
        die "tag $tag already exists on $(git rev-parse --short=7 "$existing"), not on HEAD: bump VERSION instead of moving a released tag"
    fi
fi

tag_cmd="git tag -a $tag -m \"liveplay $version (contract $contract)\""
note "version $version, contract $contract, channel $channel, tag $tag on $head_short"
if [ "$create_tag" -eq 0 ]; then
    echo "would run:"
    if [ "$create" -eq 1 ]; then
        echo "\$ $tag_cmd"
    else
        echo "\$ (tag already on HEAD, nothing to create)"
    fi
    echo "\$ # publish path: hub pipeline (nrv pipeline run / hub API), channel=$channel version=$version commit=$head_sha"
    note "dry-run: nothing was written to git — re-run with --tag to create the local tag"
    note "Actions is disabled; this helper never pushes tags or publishes images"
    exit 0
fi

if [ -n "${note_legacy_push:-}" ]; then
    note "--push is a legacy alias for --tag; this helper never pushes"
fi

if [ "$create" -eq 1 ]; then
    git tag -a "$tag" -m "liveplay $version (contract $contract)"
    note "created annotated local tag $tag on $head_short"
else
    note "tag $tag already on HEAD — nothing to create"
fi
note "not pushed: Actions is disabled and is not a release/deploy path"
note "next: trigger the hub release pipeline (nrv pipeline run / hub API) with channel=$channel version=$version commit=$head_sha"
if [ "$channel" = "stable" ]; then
    note "publish pushes only $tag; latest is promoted separately only after a green smoke"
else
    note "prerelease publishes only $tag and never moves latest"
fi
