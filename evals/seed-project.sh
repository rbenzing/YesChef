#!/usr/bin/env bash
# Every case asks about "this project", and an eval run starts in an empty
# workspace. This fills the workspace with the plugin's own tracked files as of
# HEAD, so the agent has the project to look at. It leaves out evals/, which
# holds the graders the run is scored by, and .github/, which is not the plugin.
#
# Sourced by each case's seed.sh (a scaffold script has to live in its case
# directory). The eval runner starts it in the workspace and passes the script's
# own path; on Windows that path uses backslashes.
set -euo pipefail
here="${BASH_SOURCE[0]//\\//}"
root="$(cd "$(dirname "$here")/.." && pwd)"
git -C "$root" archive HEAD -- . ':(exclude)evals' ':(exclude).github' | tar -x
