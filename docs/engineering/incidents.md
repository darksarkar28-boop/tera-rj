# Engineering Incidents & Root-Cause Catalog

Repository: `darksarkar28-boop/tera-rj`
Audited Base SHA: `0400d5fdd84f1176bf211488d51f7ed1f4528d19`

This catalog records concrete defects audited in the baseline codebase, their root causes, and their required or implemented controls.

## INC-001: Missing Server-Side Auth & Tenant Isolation on v2 APIs

- **Status:** Mitigated in Phase 0 / Enforced by Verification Gate
- **Defect:** v2 API endpoints lacked centralized server-side authentication and tenant scoping, creating a high risk of callers or stubs relying on spoofable request headers (`x-tenant-id`, `x-user-role`, `x-actor-id`, `x-actor-roles`, `x-actor-permissions`).
- **Root Cause:** No shared server-side auth middleware or persistent credential store existed in the baseline repository.
- **Resolution:** Introduced `server/utils/authGuard.ts` backed by SQLite `r31_api_keys` and `r31_sessions` tables, deriving tenant and actor identity strictly on the server and rejecting spoofable identity headers.

## INC-002: Volatile In-Memory Runtime State Lost on Restart

- **Status:** Mitigated in Phase 0 / Enforced by Verification Gate
- **Defect:** Baseline utilities (`server/utils/cache.ts` and `rateLimitStore` in `server/utils/security.ts`) stored operational state in volatile in-memory `Map` structures that are wiped on process restart and cannot survive across worker lifecycles.
- **Root Cause:** Absence of a durable relational storage layer and migration pipeline.
- **Resolution:** Standardized on `db/migrations/*.sql` (`IF NOT EXISTS` DDL) and `server/utils/db.ts` WAL-mode `node:sqlite` repositories. Volatile in-memory `Map` runtime adapters are prohibited in new production routes.

## INC-003: Pre-Existing Baseline TypeScript Errors (`TS2558` / `TS7006`)

- **Status:** Documented & Isolated
- **Defect:** The baseline commit `0400d5fdd84f1176bf211488d51f7ed1f4528d19` contains 31 pre-existing `TS2558` and `TS7006` type errors related to `$fetch<T>` generics in legacy Vue/Nitro files.
- **Root Cause:** Untyped or loosely typed `$fetch<T>` invocations in baseline components and server routes.
- **Resolution:** Baseline errors are documented and isolated so they do not mask regressions. All new files under `core/*`, `server/api/v2/*`, and `pages/unified/*` must pass strict TypeScript checks with **0 errors**.

## INC-004: Missing Fail-Closed PR Evidence & Diff Verification Gate

- **Status:** Resolved in Phase 0
- **Defect:** Pull requests could be merged without machine-verified test reports, diff policy checks, or proof that shortcuts (weak crypto, spoofable headers, in-memory route stores) were absent.
- **Root Cause:** No automated verification script or required GitHub Actions workflow existed in `.github/workflows/`.
- **Resolution:** Added `scripts/ci/verify-pr-evidence.mjs` and `.github/workflows/ci.yml` to enforce fail-closed diff and JSON test-report verification on every PR.

## INC-005: Issue #2 Remaining Acceptance Item (TeraBox Playback Selection)

- **Status:** Open — Tracked in Production Queue
- **Defect:** Issue #2 still has an unresolved acceptance criterion regarding short preview versus full-length TeraBox playback selection.
- **Root Cause:** Playback stream selection logic in the baseline downloader/player flow does not yet distinguish and select full-length streams over short preview streams consistently.
- **Resolution:** Tracked in the active production queue for dedicated implementation and regression testing.


## INC-006 — Session bootstrap imported a dependent PR

The Foundation failed typechecking because its v2 handler imported the standalone application's adapter from R31-F38. The envelope described in OpenAPI also differed from the client view. The shared service now owns the signed bootstrap response, resolves preferences by verified tenant and actor, and includes the shell contract fields. The packaged integration tests start two independent servers outside the checkout and cover authorization, contention, rollback, credential rotation and persistence.

The static PM2 import also pulled generated Nitro globals into source typechecking after a build. The root launcher resolves the entry URL at runtime. Run typecheck both on a clean checkout and after a packaged run.
