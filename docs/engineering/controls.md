# Engineering Controls Inventory

Repository: `darksarkar28-boop/tera-rj`
Owner: `@darksarkar28-boop`

This document inventories the in-repo technical, policy, and governance controls as well as the host-side scripts required to activate branch protection and local standing guidance.

## 1. CI & Verification Gate Controls

| Control | Path | Purpose |
| --- | --- | --- |
| Verification Gate Workflow | `.github/workflows/tera-rj-verification-gate.yml` | Runs deterministic install, lint, typecheck, build, JSON test runner, and fail-closed PR evidence checks on pull requests. |
| JSON Test Runner | `scripts/ci/run-tests-json.mjs` | Executes automated tests and writes a machine-readable JSON test report for gate validation. |
| PR Evidence Verifier | `scripts/ci/verify-pr-evidence.mjs` | Fail-closed policy checker validating PR diffs and test reports against 4-layer production rules (zero spoofable headers, zero weak crypto, zero volatile `Map` route adapters, non-empty test evidence). |

## 2. Runtime Security & Persistence Controls

| Control | Path | Purpose |
| --- | --- | --- |
| Server-Side Auth Guard | `server/utils/authGuard.ts` | Authenticates requests against SQLite `r31_api_keys` / `r31_sessions`, enforces tenant/actor identity server-side, and blocks spoofable identity headers. |
| Environment Secret Validator | `server/utils/env.ts` | Validates required runtime secrets and configuration at startup; eliminates hardcoded secrets. |
| Durable SQLite Layer | `server/utils/db.ts` & `db/migrations/*.sql` | Provides WAL-mode `node:sqlite` connection management and idempotent `IF NOT EXISTS` schema migrations. |

## 3. Repository Governance & Policy Controls

| Control | Path | Purpose |
| --- | --- | --- |
| Code Ownership | `CODEOWNERS` | Requires `@darksarkar28-boop` review for CI workflows, verification scripts, engineering docs, core security/DB utilities, `AGENTS.md`, and `CONTRIBUTING.md`. |
| Pull Request Template | `.github/pull_request_template.md` | Enforces tracker safety (`Part of #6` / `Part of #7`), acceptance evidence tables, negative-case proof, exact verification outputs, and the 8-item completion checklist. |
| Contributor & Agent Standard | `CONTRIBUTING.md` | Defines branch naming, 4-layer completion standards, zero-shortcut rules, and mandatory regression proof. |
| Engineering Documentation | `docs/engineering/verification.md`, `docs/engineering/incidents.md`, `docs/engineering/controls.md` | Durable reference for verification commands, incident root causes, and control coverage. |

## 4. Host-Side Activation Controls

The following scripts live in `ci/` and are executed by the repository maintainer on a trusted host with GitHub CLI / local environment access:

- **`ci/protect-main.sh`**: Applies GitHub branch protection rules to `main` (required status checks from `.github/workflows/tera-rj-verification-gate.yml`, pull request review enforcement with `CODEOWNERS`, linear/clean merge safeguards, and prevention of force-pushes or direct commits).
- **`ci/install-standing-guide.sh`**: Installs or synchronizes the standing engineering guide (`AGENTS.md` / governance references) into the local workstation or agent environment so contributors and AI agents operate under the same verification rules.
