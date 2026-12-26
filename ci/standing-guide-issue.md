# Standing Engineering Guide — `tera-rj` (100% Production Standard)

> **Pinned Repository Guide** — All contributors and automated agents working on `darksarkar28-boop/tera-rj` must adhere to these standards before opening or merging any pull request into `master`.

---

## 1. The 4-Layer 100% Production Standard

Every change merged to `master` must satisfy all four production readiness layers—no stubs, placeholders, silent fallbacks, or unverified code paths:

1. **Layer 1 — Static Analysis, Types & Code Hygiene**
   - Clean type checks, linting, and formatting with zero warnings/errors introduced.
   - No dead code, leftover debug logging, hardcoded secrets, or unimplemented `TODO` stubs in production paths.
2. **Layer 2 — Build & Automated Test Verification**
   - Production builds succeed cleanly and deterministically.
   - Unit, integration, and regression tests cover both happy paths and failure modes with real assertions (no skipped or tautological tests).
3. **Layer 3 — Runtime Reliability & Security Hardening**
   - Strict input validation, explicit error handling, and **fail-closed authentication/authorization** across all protected routes and server handlers.
   - No sensitive tokens, credentials, or internal stack traces leaked to clients or logs.
4. **Layer 4 — PR Evidence & CI Governance Gate**
   - Every PR must pass the required **`tera-rj Verification Gate`** status check, including `verify-pr-evidence.mjs`.
   - Changes require at least 1 approving review, code owner review, resolved review threads, and linear commit history on `master`.

---

## 2. Fail-Closed Auth Guard Requirement

All authenticated endpoints, admin operations, and privileged server utilities must be **fail-closed by default**:

- **Default Deny:** If an authentication token, session, signature, API key, or required server environment variable is missing, malformed, expired, or unverifiable, execution **must reject immediately** (`401 Unauthorized` or `403 Forbidden`).
- **No Permissive Fallbacks:** Never fall back to guest/admin bypasses, empty-string secret comparisons, or permissive `dev` defaults when auth configuration is absent.
- **Explicit Guard Tests:** Any PR modifying auth middleware, route guards, or privileged handlers must include automated tests proving unauthenticated and unauthorized requests are rejected.

---

## 3. PR Evidence Verification (`verify-pr-evidence.mjs`)

The CI workflow runs `verify-pr-evidence.mjs` as part of the required **`tera-rj Verification Gate`** check. Every pull request description must include verifiable evidence:

- **Scope & Summary:** Clear description of what changed and why.
- **Verification Evidence:** Exact commands executed (build, lint, typecheck, test suite, targeted checks) and their observed pass results.
- **Auth & Security Check:** Explicit confirmation that fail-closed auth guards and secret hygiene are preserved (or details of any security-sensitive updates).
- **Tracker Reference:** Proper issue linkage following the tracker rules below.

PRs missing required evidence sections or failing `verify-pr-evidence.mjs` will be blocked from merging automatically.

---

## 4. Tracker Linking Rules (`Part of #6` / `Part of #7`)

To keep parent roadmap and engineering trackers accurate and prevent premature closure:

- Every PR implementing work tracked under the active parent issues **must** include `Part of #6` or `Part of #7` (as applicable) in the PR description.
- **Do NOT use auto-closing keywords** (`Closes #6`, `Fixes #6`, `Resolves #6`, `Closes #7`, `Fixes #7`, `Resolves #7`) on partial/incremental PRs.
- Parent tracker issues `#6` and `#7` are closed only after all child deliverables are merged and verified on `master`.

---

## 5. Branch Protection Enforcement (`master`)

The default branch `master` is protected via `ci/main-rules.json` (applied with `ci/protect-main.sh`):

- Pull request required with **1 approving review** and **code owner review**
- Stale approvals dismissed on new pushes
- All review conversations must be resolved
- **Linear history** enforced; force-pushes and branch deletion blocked
- Required status check: **`tera-rj Verification Gate`**
