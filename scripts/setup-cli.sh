#!/usr/bin/env bash
set -euo pipefail

project_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
commit="$(tr -d '[:space:]' < "$project_dir/.temporal-cli-version")"
binary="${TEMPORAL_CLI_BIN:-/tmp/temporal-ts}"
source_dir="${TEMPORAL_CLI_SOURCE_DIR:-}"
temporary_source=""
trap 'if [[ -n "$temporary_source" ]]; then rm -rf "$temporary_source"; fi' EXIT

if [[ -z "$source_dir" ]]; then
  temporary_source="$(mktemp -d "${TMPDIR:-/tmp}/temporal-demo-cli.XXXXXX")"
  source_dir="$temporary_source"
  git -C "$source_dir" init --quiet
  git -C "$source_dir" remote add origin https://github.com/temporalio/cli.git
  git -C "$source_dir" fetch --quiet --depth=1 origin "$commit"
  git -C "$source_dir" checkout --quiet --detach FETCH_HEAD
fi

if [[ "$(git -C "$source_dir" rev-parse HEAD)" != "$commit" ]]; then
  printf 'CLI source must be at pinned commit %s.\n' "$commit" >&2
  exit 1
fi
if ! git -C "$source_dir" diff --quiet HEAD --; then
  printf 'CLI source has uncommitted changes; use a clean checkout.\n' >&2
  exit 1
fi

printf 'Building CLI %s from fx/time-skipping-cli...\n' "$commit"
(cd "$source_dir" && go build -mod=readonly \
  -ldflags "-X github.com/temporalio/cli/internal/temporalcli.Version=0.0.0-demo.${commit:0:7}" \
  -o "$binary" ./cmd/temporal)
"$binary" --version
printf 'CLI binary: %s\n' "$binary"
