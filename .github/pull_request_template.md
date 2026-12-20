## Summary & Tracker Reference

<!--
MASTER TRACKER SAFETY RULE:
NEVER write `Closes #6`, `Fixes #6`, `Closes #7`, or `Fixes #7`.
ALWAYS use `Part of #6 (<FEATURE_IDs>)` or `Part of #7 (<FEATURE_IDs>)`.
-->

- **Tracker:** `Part of #6 (<FEATURE_IDs>)` / `Part of #7 (<FEATURE_IDs>)`
- **Branch:** `<chore/* or prod/batch-<N>-*>`
- **Summary:** Concise description of what this PR implements or fixes.

## Acceptance Evidence Table

| Feature ID / Requirement | Layer 1 (SQLite / Migration) | Layer 2 (Domain / Crypto / Resilience) | Layer 3 (Auth / Zod Route / Alias) | Layer 4 (UI Page / Tests) | Status |
| --- | --- | --- | --- | --- | --- |
| `<ID>` | `<migration & repo path>` | `<controls implemented>` | `<route & alias paths>` | `<page & test paths>` | `Verified` |

## Before-Fix / Negative-Case Proof

Document reproducible negative test cases (auth denial `401`/`403`, cross-tenant isolation, invalid payload `400`/`422`, rate limit `429`, optimistic lock conflict `409`, or pre-fix failure reproduction):

- `<Case 1>`: `<expected vs observed result>`
- `<Case 2>`: `<expected vs observed result>`

## Exact Verification Commands & Results

```bash
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm build
pnpm test
node scripts/ci/run-tests-json.mjs
node scripts/ci/verify-pr-evidence.mjs --diff <file> --test-report <file>
```

| Command | Exit Code | Notes / Summary |
| --- | --- | --- |
| `pnpm install --frozen-lockfile` | `<0>` | `<output summary>` |
| `pnpm lint` | `<0>` | `<output summary>` |
| `pnpm typecheck` | `<0 / isolated baseline>` | `<0 errors in new core/*, server/api/v2/*, pages/unified/*>` |
| `pnpm build` | `<0>` | `<output summary>` |
| `pnpm test` | `<0>` | `<pass/fail counts>` |
| `node scripts/ci/run-tests-json.mjs` | `<0>` | `<report path & counts>` |
| `node scripts/ci/verify-pr-evidence.mjs --diff <file> --test-report <file>` | `<0>` | `<gate result>` |

## Mandatory Checklist (8 Items)

- [ ] **1. Layer 1 Persistence:** Normalized SQLite `db/migrations/*.sql` (`IF NOT EXISTS`) + live `node:sqlite` repositories; zero volatile in-memory `Map` adapters in routes.
- [ ] **2. Layer 2 Crypto & Resilience:** Real Node `crypto` only (`HMAC-SHA256`, `AES-256-GCM`, `SHA-256`, `Ed25519`, `timingSafeEqual`; zero FNV-1a/MD5), per-tenant isolation, circuit breakers (5 fails/30s), rate limiters (429), `Idempotency-Key`, optimistic locking (409), immutable ledgers, soft-deletes, Kahn DAG cycle checks, and CloudEvents 1.0 + SSE where applicable.
- [ ] **3. Layer 3 Auth & Secrets:** Server-side auth via `server/utils/authGuard.ts` and validated secrets via `server/utils/env.ts`; zero spoofable identity headers (`x-tenant-id`, `x-actor-id`, `x-actor-roles`, `x-actor-permissions`) and zero hardcoded secrets.
- [ ] **4. Layer 3 API Routes:** Dedicated Zod-validated Nitro REST route per feature + exact roadmap slug alias routes.
- [ ] **5. Layer 4 UI Integration:** Mounted interactive Nuxt 3 / Vue 3 CRUD page (`pages/unified/batch-<N>.vue`) wired via authenticated `fetch()`.
- [ ] **6. Positive & Negative Tests:** Both happy-path and negative/security regression tests added and passing.
- [ ] **7. Type Safety:** Zero TypeScript errors in all new `core/*`, `server/api/v2/*`, and `pages/unified/*` files.
- [ ] **8. Tracker Safety:** PR title, body, and commits use `Part of #6` / `Part of #7` and NEVER use `Closes #6`, `Fixes #6`, `Closes #7`, or `Fixes #7`.

## Draft-PR Rule

If any item in the 8-item checklist above is incomplete or any required verification command has not passed, this PR **MUST remain a Draft PR** until 100% complete.
