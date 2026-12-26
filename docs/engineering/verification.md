# Engineering Verification Standard

Repository: `darksarkar28-boop/tera-rj`
Branch policy: All changes must pass local and CI verification before merge to `master`.

## Baseline Local & CI Commands

Run these commands from the repository root in order:

```bash
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm build
pnpm test
pnpm test:player
node --test tests/workspace.browser.mjs
node scripts/ci/run-tests-json.mjs --out /tmp/tera-tests.json tests/*.test.mjs scripts/ci/*.test.mjs
git diff origin/master...HEAD > /tmp/tera.diff
node scripts/ci/verify-pr-evidence.mjs --diff /tmp/tera.diff --test-report /tmp/tera-tests.json
```

- `pnpm install --frozen-lockfile` — Installs deterministic dependencies matching `pnpm-lock.yaml`.
- `pnpm lint` — Runs static lint checks across source files.
- `pnpm typecheck` — Verifies TypeScript types (all new `core/*`, `server/api/v2/*`, and `pages/unified/*` files must have 0 errors; see `docs/engineering/incidents.md#inc-003`).
- `pnpm build` — Builds the Nuxt 3 / Nitro production bundle.
- `pnpm test` — Executes the automated test suite.
- `node scripts/ci/run-tests-json.mjs` — Runs the test suite and emits the structured JSON test report consumed by the verification gate.
- `node scripts/ci/verify-pr-evidence.mjs --diff <file> --test-report <file>` — Fail-closed verification gate validating the PR diff against security, persistence, route, and test-report requirements.

## 4-Layer 100% Production Completion Checklist

Every feature batch must satisfy all four layers before a PR can move out of Draft:

### Layer 1 — Persistence & Schema
- [ ] Normalized SQLite schema defined in `db/migrations/*.sql` using idempotent `IF NOT EXISTS` DDL.
- [ ] Live `node:sqlite` repository classes backed by `server/utils/db.ts` (WAL mode).
- [ ] Zero volatile in-memory `Map` runtime adapters in route handlers or production services.

### Layer 2 — Domain Logic, Security & Resilience
- [ ] Real Node `crypto` primitives ONLY: `HMAC-SHA256`, `AES-256-GCM`, `SHA-256`, `Ed25519`, and `crypto.timingSafeEqual` (zero FNV-1a, zero MD5, zero stub hashes).
- [ ] Strict per-tenant isolation enforced on every query and mutation.
- [ ] Per-tenant sliding-window circuit breakers (5 failures / 30s window).
- [ ] Per-tenant adaptive token-bucket rate limiters returning HTTP `429`.
- [ ] `Idempotency-Key` support for non-idempotent write endpoints.
- [ ] Optimistic locking returning HTTP `409` on version conflicts.
- [ ] Immutable usage ledgers for auditable/billable operations.
- [ ] Cascading soft-deletes preserving referential audit trails.
- [ ] Kahn DAG topological cycle checks for workflow/dependency graphs.
- [ ] CloudEvents 1.0 envelopes + Server-Sent Events (SSE) streaming where eventing applies.

### Layer 3 — Auth, Secrets & API Surface
- [ ] Real server-side authentication and authorization via `server/utils/authGuard.ts` (backed by SQLite API keys/sessions).
- [ ] Validated environment secrets via `server/utils/env.ts` (zero hardcoded secrets or fallback keys).
- [ ] Zero trust in spoofable client headers (`x-tenant-id`, `x-actor-id`, `x-actor-roles`, `x-actor-permissions`).
- [ ] One dedicated Zod-validated Nitro REST route per feature under `server/api/v2/`.
- [ ] Exact roadmap slug alias routes mounted and verified.

### Layer 4 — Interactive UI & Regression Proof
- [ ] Mounted interactive Nuxt 3 / Vue 3 CRUD page (`pages/unified/batch-<N>.vue`) wired via authenticated `fetch()`.
- [ ] Automated positive regression tests covering end-to-end happy paths and persistence across reads/writes.
- [ ] Automated negative regression tests proving auth rejection (401/403), cross-tenant isolation, validation errors (400/422), rate limits (429), and version conflicts (409).

## Master Tracker Safety Rule

- **NEVER** write `Closes #6`, `Fixes #6`, `Closes #7`, or `Fixes #7` in PR titles, PR bodies, or commit messages.
- **ALWAYS** reference master trackers using `Part of #6 (<FEATURE_IDs>)` or `Part of #7 (<FEATURE_IDs>)` so partial batch merges do not prematurely auto-close master tracking issues.


## R31 workspace and stacked feature checks

Use the [workspace runbook](workspace.md) for deployment. Run browser tests after building. The test hosts need FFmpeg and Chrome or the Playwright Chromium headless shell. Set `CHROME_PATH` to the local executable if needed.

CI targets `master` and `prod/foundation-80pr`. It verifies the actual PR body and three-dot diff independently of technical validation. A feature branch must contain its matching `tests/isolated/r31-fNN.test.mjs` file. The test runner includes every installed isolated suite on the merge candidate. A passing gate on the Foundation alone cannot certify an unmerged feature. Keep acceptance boxes open until each requested behavior works.
