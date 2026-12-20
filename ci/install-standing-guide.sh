#!/usr/bin/env bash
set -euo pipefail

REPO="${REPO:-darksarkar28-boop/tera-rj}"
TITLE="${ISSUE_TITLE:-Standing Engineering Guide: 100% Production Standard & PR Governance}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BODY_FILE="${SCRIPT_DIR}/standing-guide-issue.md"
DRY_RUN=false

usage() {
  cat <<'EOF'
Usage: install-standing-guide.sh [--dry-run] [--repo owner/name] [--title "Issue Title"]

Posts ci/standing-guide-issue.md as a GitHub issue in the target repository
using the authenticated GitHub CLI session (gh auth login).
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
    --title)
      if [[ $# -lt 2 ]]; then
        echo "Error: --title requires a title argument." >&2
        exit 1
      fi
      TITLE="$2"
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

if [[ ! -f "${BODY_FILE}" ]]; then
  echo "Error: Standing guide markdown not found at ${BODY_FILE}" >&2
  exit 1
fi

if [[ "${DRY_RUN}" == "true" ]]; then
  echo "[DRY-RUN] Target repository : ${REPO}"
  echo "[DRY-RUN] Issue title       : ${TITLE}"
  echo "[DRY-RUN] Body file         : ${BODY_FILE}"
  echo "[DRY-RUN] Command           : gh issue create --repo \"${REPO}\" --title \"${TITLE}\" --body-file \"${BODY_FILE}\""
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

ISSUE_URL="$(
  gh issue create \
    --repo "${REPO}" \
    --title "${TITLE}" \
    --body-file "${BODY_FILE}"
)"

echo "Created standing guide issue: ${ISSUE_URL}"
echo "Reminder: Pin this issue in ${REPO} so it remains visible at the top of the Issues tab."
