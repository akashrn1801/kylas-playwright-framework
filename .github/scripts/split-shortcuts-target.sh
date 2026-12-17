#!/bin/bash
# ============================================================================
# split-shortcuts-target.sh
# Splits a detect-tests.sh path target into "shortcuts paths" (run by the
# run-shortcuts-tests stage, after the core shards and the rerun) and
# "everything else" (run by the scoped run-tests job), so a shortcuts test is
# never run twice and never dropped. Same shape as split-formfields-target.sh;
# run it on the target AFTER the formFields paths were split off.
#
# Usage: bash .github/scripts/split-shortcuts-target.sh "<TARGET>"
# Prints three key=value lines on stdout:
#   shortcuts_selected=true|false
#   shortcuts_target=<shortcuts paths, space separated>
#   rest_target=<all other paths, space separated>
#
# The prefixes come from config/stageSuites.json (uiDir/rbacDir), the same file
# scripts/plan-shards.ts reads with --split-stage-suites, never from
# config/sharedConfigSuites.json (shortcuts is not a shared-config suite). It is
# an explicit path-prefix rule, never a grep substring. (plan-shards strips the
# leading "tests/" because `playwright --list` reports paths relative to the
# tests root; detect-tests.sh emits repo-relative paths, so they stay intact.)
# A directory token (`tests/ui/shortcuts/`, with or without the trailing slash)
# or a file inside either directory counts as a shortcuts path.
#
# A target that is a flag (e.g. "--grep @smoke") is passed through untouched:
# there are no paths to split (the few @smoke shortcuts tests stay in the scoped
# job, as the @smoke formFields tests do).
# ============================================================================
set -e

TARGET="$1"
REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"

TARGET="$TARGET" REPO_ROOT="$REPO_ROOT" node -e '
const fs = require("fs");
const path = require("path");
const cfg = JSON.parse(fs.readFileSync(path.join(process.env.REPO_ROOT, "config/stageSuites.json"), "utf-8"));
const others = Object.keys(cfg).filter((k) => k !== "shortcuts");
if (others.length > 0) {
  // WHY fail: only shortcuts has a dedicated CI stage. Another stage suite
  // would be dropped from the scoped job here and run nowhere.
  process.stderr.write("::error::config/stageSuites.json has suite(s) besides shortcuts (" + others.join(", ") + ") but only shortcuts has a dedicated CI stage — refusing to split, its tests would be dropped.\n");
  process.exit(1);
}
if (!cfg.shortcuts || !cfg.shortcuts.uiDir || !cfg.shortcuts.rbacDir) {
  process.stderr.write("::error::config/stageSuites.json has no shortcuts entry with uiDir and rbacDir — refusing to split.\n");
  process.exit(1);
}
const prefixes = [cfg.shortcuts.uiDir, cfg.shortcuts.rbacDir].map((d) => d.replace(/\/+$/, "") + "/");
const tokens = (process.env.TARGET || "").split(/\s+/).filter(Boolean);
const sc = [];
const rest = [];
if (tokens.some((t) => t.startsWith("-"))) {
  rest.push(...tokens);
} else {
  for (const raw of tokens) {
    const t = raw.replace(/^\.\//, "");
    const inStage = prefixes.some((p) => t.startsWith(p) || t + "/" === p);
    (inStage ? sc : rest).push(raw);
  }
}
console.log("shortcuts_selected=" + (sc.length > 0));
console.log("shortcuts_target=" + sc.join(" "));
console.log("rest_target=" + rest.join(" "));
'
