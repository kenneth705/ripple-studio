#!/bin/bash
# Lint + check every template root in isolation.
#
# A template folder holds three root files (index.html, index-4x5.html, index-1x1.html) by contract, which
# `hyperframes lint` on the folder always reports as multiple_root_compositions. Pipelines render one root
# per bundle, so this script stages each aspect the way it is rendered: a copy of the template with that
# root as the only index.html, under renders/_check/<template>-<aspect>/ (gitignored), then runs
# `lint` and `check --json` there and prints a one-line summary per root.
#
#   bash packages/compositions/scripts/check-all.sh [template ...]
set -uo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
export HYPERFRAMES_NO_TELEMETRY=1 HYPERFRAMES_NO_UPDATE_CHECK=1 HYPERFRAMES_NO_AUTO_INSTALL=1
node "$HERE/scripts/build.mjs" --check || exit 1
TEMPLATES=("$@"); [ ${#TEMPLATES[@]} -eq 0 ] && TEMPLATES=(static-to-motion localized-broll broll-structure ugc)
STATUS=0
for T in "${TEMPLATES[@]}"; do
  for A in 9x16 4x5 1x1; do
    case "$A" in 9x16) ROOT=index.html;; 4x5) ROOT=index-4x5.html;; 1x1) ROOT=index-1x1.html;; esac
    D="$HERE/renders/_check/$T-$A"
    rm -rf "$D"; mkdir -p "$D"
    cp -R "$HERE/templates/$T/assets" "$HERE/templates/$T/compositions" "$D/"
    cp "$HERE/templates/$T/$ROOT" "$D/index.html"
    [ -f "$HERE/templates/$T/hyperframes.json" ] && cp "$HERE/templates/$T/hyperframes.json" "$D/"
    CHECK=$(cd "$D" && npx --yes hyperframes@0.9.13 check --json 2>/dev/null)
    echo "$CHECK" > "$D/check.json"
    SUMMARY=$(node -e '
      const chk = JSON.parse(process.argv[1] || "{}");
      const cats = ["lint", "runtime", "layout", "motion", "contrast", "craft", "audio"];
      const parts = []; const codes = new Set();
      for (const c of cats) {
        const r = chk[c]; if (!r || !r.findings) continue;
        const e = r.findings.filter(f => f.severity === "error").length, w = r.findings.filter(f => f.severity === "warning").length, i = r.findings.length - e - w;
        if (r.findings.length) parts.push(`${c}(e${e} w${w} i${i})`);
        r.findings.filter(f => f.severity !== "info").forEach(f => codes.add(f.code));
      }
      console.log(`ok=${chk.ok} ${parts.join(" ") || "no findings"} ${[...codes].join(",")}`);
    ' "$CHECK" 2>&1)
    echo "$T $A: $SUMMARY"
    echo "$SUMMARY" | grep -q "ok=true" || STATUS=1
  done
done
exit $STATUS
