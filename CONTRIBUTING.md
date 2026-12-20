# Contributing to `tera-rj`

These rules apply equally to human contributors and AI agents working on `darksarkar28-boop/tera-rj`.

## 1. Branch Naming

- Governance, CI, tooling, and documentation changes: `chore/<short-kebab-description>`
- Production feature batches: `prod/batch-<N>-<short-kebab-description>`
- Never commit directly to `main`. Open a pull request for every change.

## 2. 4-Layer Production Standard

Every production feature must be 100% complete across all four layers (see `docs/engineering/verification.md` for the full checklist):

1. **Layer 1 (Persistence):** Normalized SQLite schema in `db/migrations/*.sql` (`IF NOT EXISTS` DDL) + live `node:sqlite` repositories via `server/utils/db.ts`. Zero volatile in-memory `Map` adapters in routes.
2. **Layer 2 (Domain & Security):** Real Node `crypto` ONLY (`HMAC-SHA256`, `AES-256-GCM`, `SHA-256`, `Ed25519`, `timingSafeEqual`; zero FNV-1a or MD5), strict per-tenant isolation, per-tenant sliding-window circuit breakers (5 fails/30s), per-tenant adaptive token-bucket rate limiters (429), `Idempotency-Key`, optimistic locking (409), immutable usage ledgers, cascading soft-deletes, Kahn DAG cycle checks, and CloudEvents 1.0 + SSE.
3. **Layer 3 (Auth & API):** Server-side auth via `server/utils/authGuard.ts`, validated env secrets via `server/utils/env.ts`, zero spoofable `x-tenant-id`/`x-actor-id`/`x-actor-roles`/`x-actor-permissions` headers, zero hardcoded secrets, one dedicated Zod-validated Nitro REST route per feature, and exact roadmap slug alias routes.
4. **Layer 4 (UI & Tests):** Mounted interactive Nuxt 3 / Vue 3 CRUD page (`pages/unified/batch-<N>.vue`) wired via authenticated `fetch()`, backed by automated positive and negative regression tests.

## 3. Zero-Shortcut Policy

- Do not ship mock/stub handlers, hardcoded credentials, or in-memory fallbacks in production routes.
- Do not bypass or weaken `scripts/ci/verify-pr-evidence.mjs` or `.github/workflows/tera-rj-verification-gate.yml`.
- All new files under `core/*`, `server/api/v2/*`, and `pages/unified/*` must pass strict TypeScript with **0 errors**.
- Incomplete work must remain a **Draft PR** until all four layers and verification commands pass.

## 4. Mandatory Positive & Negative Test Proof

Every PR must include automated test coverage demonstrating both:
- **Positive cases:** End-to-end happy paths, SQLite persistence, and valid authenticated UI/API flows.
- **Negative cases:** Before-fix or failure-mode proof covering unauthorized/unauthenticated requests (`401`/`403`), cross-tenant access denial, schema validation rejection (`400`/`422`), rate limiting (`429`), and optimistic locking conflicts (`409`).

Run and record exact results for:
```bash
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm build
pnpm test
node scripts/ci/run-tests-json.mjs
node scripts/ci/verify-pr-evidence.mjs --diff <file> --test-report <file>
```

## 5. Master Tracker Safety Rule

- **NEVER** write `Closes #6`, `Fixes #6`, `Closes #7`, or `Fixes #7` in any PR title, PR description, or commit message.
- **ALWAYS** link work to master tracking issues using:
  - `Part of #6 (<FEATURE_IDs>)`
  - `Part of #7 (<FEATURE_IDs>)`
