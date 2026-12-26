#!/usr/bin/env bash
set -euo pipefail

REPO="${REPO:-darksarkar28-boop/tera-rj}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RULES_FILE="${SCRIPT_DIR}/main-rules.json"
RULESET_NAME="Protect master (tera-rj)"
DRY_RUN=false

usage() {
  cat <<'EOF'
Usage: protect-main.sh [--dry-run] [--repo owner/name]

Applies ci/main-rules.json to the target GitHub repository using the
authenticated GitHub CLI session (gh auth login). No tokens are hardcoded.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run|-n)
      DRY_RUN=true
      shift
      ;;
    --repo)
      if [[ $# -lt 2 ]]; then
        echo "Error: --repo requires an owner/name argument." >&2
        exit 1
      fi
      REPO="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ ! -f "${RULES_FILE}" ]]; then
  echo "Error: Ruleset payload not found at ${RULES_FILE}" >&2
  exit 1
fi

if [[ "${DRY_RUN}" == "true" ]]; then
  echo "[DRY-RUN] Target repository : ${REPO}"
  echo "[DRY-RUN] Ruleset name      : ${RULESET_NAME}"
  echo "[DRY-RUN] Payload file      : ${RULES_FILE}"
  echo "[DRY-RUN] Would apply ruleset via: gh api --method POST repos/${REPO}/rulesets --input \"${RULES_FILE}\""
  exit 0
fi

if ! command -v gh >/dev/null 2>&1; then
  echo "Error: GitHub CLI (gh) is not installed or not in PATH." >&2
  exit 1
fi

if ! gh auth status >/dev/null 2>&1; then
  echo "Error: GitHub CLI is not authenticated. Run 'gh auth login' first." >&2
  exit 1
fi

EXISTING_ID="$(
  gh api \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "repos/${REPO}/rulesets" \
    --jq ".[] | select(.name == \"${RULESET_NAME}\") | .id" | head -n 1 || true
)"

if [[ -n "${EXISTING_ID}" ]]; then
  echo "Updating existing ruleset '${RULESET_NAME}' (ID: ${EXISTING_ID}) on ${REPO}..."
  gh api \
    --method PUT \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "repos/${REPO}/rulesets/${EXISTING_ID}" \
    --input "${RULES_FILE}" >/dev/null
  echo "Successfully updated ruleset '${RULESET_NAME}' (ID: ${EXISTING_ID}) on ${REPO}."
else
  echo "Creating ruleset '${RULESET_NAME}' on ${REPO}..."
  gh api \
    --method POST \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "repos/${REPO}/rulesets" \
    --input "${RULES_FILE}" >/dev/null
  echo "Successfully created ruleset '${RULESET_NAME}' on ${REPO}."
fi
