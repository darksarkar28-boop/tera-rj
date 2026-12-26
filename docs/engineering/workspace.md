# R31 workspace operations

The shared workspace serves authenticated personal settings at `/unified/batch-8`. Use a Node 24 server with the repository version in `.node-version`. The SQLite service needs a writable persistent volume. Do not deploy this path to a stateless edge function. The existing public player can run independently of the optional authenticated workspace.

## Prepare the release

1. Use the locked package manager. Run `pnpm install --frozen-lockfile`, `pnpm lint`, `pnpm typecheck` and `pnpm build`. Keep the complete `.output` folder. Its server must include `db/migrations`. The runtime can also be started with `node server.js` from the project root.
2. Mount a dedicated local directory owned by the runtime user. Set permissions to 0700 and keep the database, WAL and shared-memory files together. Use a single host with local locking. The two-process test covers SQLite on the same host. Cross-region writers require the data migration in the release tracker.
3. Set `NODE_ENV=production` and a persistent absolute `TERA_RJ_DB_PATH` in the service environment. Provision `TERA_RJ_AUTH_SIGNING_SECRET` and `TERA_RJ_ENCRYPTION_KEY` as independent, high-entropy secret-manager values, each at least 32 characters. Generate each separately, for example with `openssl rand -hex 32` on a trusted administration host. Never use a public Nuxt setting or place the values in Git, a URL or a build log.
4. With the release source and locked dependencies on the trusted operator host, run `node scripts/workspace.mjs migrate` against the same file before enabling traffic. The command validates configuration, applies pending SQL and reports the migration count. Startup rejects relative production database paths and gaps in the numbered SQL package before applying migrations. This release has 18 migrations, 0000 through 0017. A matching second run applies zero. Old name-only entries acquire checksums once. Compare their files with the previously deployed release before the first upgrade.
5. Start the service and verify a request to `/api/v2/session/bootstrap` without credentials returns 401. Missing secrets or inaccessible storage return 503. A valid request returns 200 and a private, non-cacheable session envelope. If the public player alone is deployed, leave workspace credentials unset. Do not expose a default key.

## Issue and retire access

The CLI is local and requires permission to read configuration and write the database. Restrict operating-system access and audit its use. These examples use an example organization and actor. Use the IDs assigned by your organization. The output includes a credential only at issuance. Store it immediately in a protected destination. Never copy command output into CI or a ticket.

```bash
node scripts/workspace.mjs issue-key editorial reviewer reader
node scripts/workspace.mjs issue-session editorial editor writer
```

Supported roles are `reader`, `writer` and `admin`. An issued API key has the selected role and the default wildcard scope. Sessions expire in one hour. To revoke a key or session, use the ID returned by issuance, for example `node scripts/workspace.mjs revoke editorial "$CREDENTIAL_ID"`. Revocation takes effect on the next authenticated request. Issue a replacement before revoking an active key. Authentication directly checks the tenant status. A disabled tenant cannot use stored credentials.

Changing the signing secret invalidates previous signed sessions and affects verification of existing receipts. Preserve prior verification material under controlled access. Reissue sessions after rotating it. Re-encrypt retained data under a planned key migration before replacing the encryption key.

## HTTP and browser behavior

Use one `X-API-Key` or `Authorization: Bearer` credential. A signed `tera_rj_session` cookie is accepted for reads. State changes require an explicit header. Set cookie transport controls and HTTPS at the issuing boundary. Conflicting identity headers are rejected. The console holds keys in the current component and never adds them to links or persistent browser storage. Disconnect cancels pending requests and clears the form and results on this page. It leaves browser cookies intact. Use the issuing service for cookie logout and the CLI for revocation.

- `GET /api/v2/session/bootstrap` returns actor, tenant, roles, all installed feature codes and a signed snapshot with the actor's own preferences. No settings yet means version zero. The signed field `can_write_preferences` requires an explicit credential, a writer or admin role and write scope. The server rechecks access before committing. The signature binds `bootstrap_claims` and is not a bearer credential.
- `PATCH /api/v2/session/preferences` accepts JSON with `expected_version`, `home_route` and `high_contrast`. Send a known body length up to 2048 bytes. Only the routes in the snapshot are allowed. The server commits the preference revision and audit event together. A stale write returns 409. Reload and review competing changes before retrying.
- The per-tenant workspace budget starts at 60 credits and refills at 10 per second. A 429 includes `Retry-After`. Roles and scopes are separate. Limited keys need `workspace:read` for loading and `workspace:write` for saving. Use both scopes for a limited editor.
- The build checks all 80 registrations in `scripts/workspaceFeatures.ts`. A feature is listed only when its GET, POST, PATCH and DELETE handlers are all installed. Keep the unique code or id next to its endpoint in each batch file. Duplicate or missing declarations stop the build. Missing feature batches are unavailable. Batch 8 retains the settings UI and shows only installed feature controls. Rebuild after integrating a branch. The shared identity guard does not confer object ownership. Each feature must enforce its own grants and revocation.

## Recovery and release proof

Drain writers and stop processing before a restore. Back up the database using SQLite's online backup API or stop all writers and checkpoint the WAL before making a consistent offline copy. Encrypt the backup and record its release commit, migration list and key versions. Test it in a separate directory with `PRAGMA integrity_check` and `PRAGMA foreign_key_check` before relying on it. Never copy a live main file alone.

If migration fails, inspect the first failed SQL file and the database history. The transaction rolls back. Keep prior SQL immutable. On downgrade use the previous release with its corresponding snapshot after fencing writers. Reconcile changes since the snapshot before reopening writes. Test two tenants, a revoked principal, a stale save and one restored settings record. Run `pnpm test`, `pnpm test:player` and `node --test tests/workspace.browser.mjs` against the built artifact with Chrome and FFmpeg installed.
