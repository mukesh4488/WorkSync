#!/usr/bin/env bash
# Vulnerability scan of built images with Trivy (run from its own container; nothing is installed).
#
#   infrastructure/docker/verify/scan-images.sh worksync/api:dev worksync/collab:dev
#
# Gate: exit 1 if an image has a HIGH or CRITICAL finding in a Node library (those are ours to fix).
# Findings in the operating system packages of the pinned base images are printed but do not fail
# the run: they are fixed by moving to a newer base image digest, which is a deliberate update.
#
# If the vulnerability database cannot be downloaded the script exits 3 and says "NOT RUN": it never
# reports a pass for a scan that did not happen.
#
# Behind a TLS-inspecting proxy set HTTPS_PROXY and SCAN_CA_BUNDLE=/path/to/ca-bundle.crt.
set -uo pipefail

CACHE="${SCAN_CACHE_DIR:-${TMPDIR:-/tmp}/worksync-trivy-cache}"
OUT="$(mktemp -d)"
mkdir -p "$CACHE"
proxy_args=()
if [ -n "${HTTPS_PROXY:-}" ]; then proxy_args+=(-e "HTTPS_PROXY=$HTTPS_PROXY" -e "https_proxy=$HTTPS_PROXY"); fi
if [ -n "${SCAN_CA_BUNDLE:-}" ]; then proxy_args+=(-e SSL_CERT_FILE=/ca.crt -v "$SCAN_CA_BUNDLE:/ca.crt:ro"); fi
trivy() {
  docker run --rm --network host "${proxy_args[@]}" -v "$CACHE:/root/.cache/trivy" \
    -v /var/run/docker.sock:/var/run/docker.sock -v "$OUT:/out" aquasec/trivy:latest "$@"
}

if ! trivy image --quiet --download-db-only >/dev/null 2>"$OUT/db.err"; then
  echo "NOT RUN: the vulnerability database could not be downloaded ($(tail -n1 "$OUT/db.err"))"
  exit 3
fi

status=0
for image in "$@"; do
  name=$(echo "$image" | tr '/:' '__')
  if ! trivy image --quiet --no-progress --skip-db-update --scanners vuln --format json \
      -o "/out/$name.json" "$image" >/dev/null 2>&1; then
    echo "NOT RUN: scanning $image failed"
    status=3
    continue
  fi
  python3 - "$OUT/$name.json" "$image" <<'PY' || status=1
import json, sys
data = json.load(open(sys.argv[1]))
libs = {"HIGH": 0, "CRITICAL": 0}
os_ = {"HIGH": 0, "CRITICAL": 0}
for result in data.get("Results", []):
    bucket = libs if result["Class"] == "lang-pkgs" else os_
    for v in result.get("Vulnerabilities") or []:
        if v["Severity"] in bucket:
            bucket[v["Severity"]] += 1
print(f'{sys.argv[2]}: libraries HIGH={libs["HIGH"]} CRITICAL={libs["CRITICAL"]}; '
      f'OS packages HIGH={os_["HIGH"]} CRITICAL={os_["CRITICAL"]} (reported, not gated)')
sys.exit(1 if libs["HIGH"] or libs["CRITICAL"] else 0)
PY
done
exit $status
