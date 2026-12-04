# Luna & Lux portal — current handoff

## Authorized architecture

The owner explicitly replaced the original MariaDB plan with **DynamoDB Local in Docker now**, with a later migration to **AWS DynamoDB**. Keep Node.js 24 and TypeScript. Do not restore Knex, MariaDB/MySQL or SQLite application dependencies.

- Server: `lbadger@192.168.0.20` (`nas`).
- Directory: `/home/lbadger/apps/luna-affiliate-portal-node`.
- Public URL: `https://affiliates.lunaandlux.com`.
- Web binding: `192.168.0.20:3000`, matching the existing host-network Cloudflare Tunnel route. No tunnel/DNS changes were needed.
- Owner email: `badger@badlox.com`.
- Persistence: named volume `luna-affiliates_dynamodb_data`, private internal Docker network, no published DynamoDB port.
- DynamoDB Local image: pinned digest in `compose.override.yaml`, version 3.3.2 at verification.

## Deployed state (2026-12-03 America/Denver / 2026-12-04 UTC)

The portal was built and deployed with DynamoDB. Public HTTPS `/health` and `/login` returned 200. The actual owner login was verified through HTTPS and redirects to `/security` until the owner enrolls an authenticator. Session cookies are Secure/HttpOnly; pages are not cached. CSS and logo return 200.

The owner account exists. Its generated initial password is stored in `.owner-initial-password` (0600, git/docker ignored) on the server and in the local project. Never print or commit that file. MFA enrollment remains a user step; no authenticator was secretly enrolled.

A DynamoDB container restart preserved the owner and all ten seeded affiliate code mappings. At initial deployment there were no orders or payout records and Shopify was unconfigured; see the connection update below. Nextcloud, its MariaDB database, audiobookshelf, and the existing tunnel were not replaced or restarted.

First private backup: `backups/luna-affiliates-20261204T041529Z-1837791.json` on the server. The backup helper stops writers, exports a checksummed snapshot, and resumes previously running services. Keep an off-server copy and a separate secure copy of the application encryption key.

## Verification

- Clean `npm ci` and `npm run build` passed on Node 24.
- All 68 existing behavior tests passed against real DynamoDB Local.
- Nine additional real DynamoDB tests passed: cross-client duplicate reconciliation, simultaneous payouts, refund/payout race, more than 100 entries per payout, concurrent rate limits, pagination beyond 1 MB, atomic failure of oversized transactions, uniqueness/reference/rollback checks, and export/restore including counters.
- Shopify responses in tests are mocked. Live Admin API connection, scopes and initial synchronization were subsequently verified below; customer-account OAuth remains unconfigured.
- Tests use a separate in-memory DynamoDB container with per-process `luna-test-<pid>` tables; never run them against the deployed database or AWS.

## Form verification fix

The browser-wide form rejection was traced to Helmet's default `Referrer-Policy: no-referrer`, which makes navigation form POSTs use `Origin: null`; the existing origin guard correctly rejected them. `src/app.ts` now sets `same-origin`, preserving internal form origins while withholding cross-origin referrers. CSRF token/origin enforcement was not relaxed. Refresh pages opened before deployment.

All 78 tests passed, including a regression through actual page middleware for login/application headers, valid tokens, missing tokens, null origins and foreign origins. Live HTTPS login/application submissions with valid session tokens reached form validation; foreign-origin submissions remained 403. No test accounts were created. Only web was recreated; database and worker were preserved. Prior image retained as `luna-affiliates:before-csrf-fix` for rollback.

## Application approval and referral links

Deployed: applicants no longer choose a code, and applicant-submitted code fields are ignored. New-profile approval requires the owner to assign a code; legacy requested codes do not prefill approval. Connecting an existing profile preserves its code and commission rate. Existing unconnected affiliates can receive a private, single-use 48-hour invitation through Manage → Affiliates → profile → Generate invitation after saving their email. Invitations are shared manually and let the affiliate set their password.

Everyday referral links go directly to `https://lunaandlux.com?ref=CODE`; coupon codes remain available. Campaign/link tracking was removed at the owner's request: no campaign builder, click or visitor analytics, conversion reports, tracking cookies, click-to-order matching, tracking CSV column or storefront snippet. Previously shared `/r/CODE` URLs are plain redirects that ignore query parameters. Dashboard reporting covers code-attributed orders, sales, average order value, commissions and payouts. Legacy click storage definitions remain only for backup compatibility; historical data is not destructively purged.

Clean dependency installation, the 80-test full suite, then 18 targeted tests including the new owner-only code assignment test passed; final TypeScript and production Docker builds passed. Verified public HTTPS health, application form without code choice, same-origin form policy, everyday URL generation, untracked legacy redirects and campaign prefetch without adding click records. Only web was recreated; prior image retained as `luna-affiliates:before-campaign-links`.

## Implementation and operational boundaries

`src/store.ts` uses AWS SDK v3 Query and TransactWriteItems with optimistic collection revisions. Unique fields, references and callbacks commit atomically; retries rerun the transaction. Reports load paginated collection partitions and filter/join in the application. This is intentionally a small-program deployment, not an optimized high-traffic DynamoDB data model; add scoped partitions/indexes and guards before substantially scaling.

Payout manifests hold settled entry IDs. Ledger reads derive `payout_id`; original commission documents remain unchanged. Refunds append adjustments. Oversized transactions/items fail before writes; cleanup is paginated. Preserve integer cents, tenant isolation, mandatory owner MFA, explicit application approval, no email-based account auto-linking, and manual payout recording only. The portal does not send money.

See `docs/database.md` for backup/restore and the AWS migration procedure. AWS migration requires a final snapshot with all writers stopped, an empty correctly keyed AWS table, suitable IAM credentials, preserving encryption keys, and verification before reopening writes. Changing configuration alone does not migrate data.

## Remaining integration work

- Owner opens `/login`, uses the private initial password, and enrolls an authenticator.
- Validate controlled paid-order/refund/cancellation scenarios before operational payouts. Shopify Admin API connection and initial sync are complete; enable `read_all_orders` if older order/refund access is required.
- Optional customer-account login requires its separate client and exact callback; it remains disabled.
- No Shopify theme attribution snippet, product setting or discount was changed. Seven app-specific webhook subscriptions are now registered. No invitation messages were sent.
- Password-reset links are generated by the owner and shared manually; automatic SMTP delivery and tax forms are not implemented.

## Shopify connection update — 2026-12-04

The owner created and installed the Shopify app and supplied client credentials in the server's private `.env`. Filled the missing `SHOPIFY_SHOP` with the connected store's verified permanent domain, `sviy1k-b9.myshopify.com`. Client-credentials authentication and a complete live order read passed on API version `2026-10`. `read_orders` is granted; `read_all_orders` is absent, so the app retains the 60-day history warning.

Created private pre-import backup `backups/luna-affiliates-20261204T151452Z-2063197.json`, then recreated web and worker to load configuration. The first automatic 60-day sync succeeded at `2026-12-04T15:14:58.535Z`: four orders stored, zero attributed to affiliates, and no sync error. Polling runs every five minutes. Registered all seven required topics at `https://affiliates.lunaandlux.com/webhooks/shopify`. Public HTTPS health and HMAC rejection/validation passed using an invalid order ID, without adding synthetic orders or queue events. This does not replace testing a real Shopify webhook delivery and refund lifecycle. Secrets remain server-only and excluded from Git.

## Historical SQL attempt — do not resume

Before the owner changed direction, a dedicated `luna_affiliates` database and subnet-restricted user were created in the existing Nextcloud MariaDB container. Migration failed before the application was deployed; no owner was created there. These unused resources were left in place, not deleted. The original private configuration is preserved as server `.env.before-dynamodb`. Review explicitly before any cleanup; do not touch the Nextcloud database or credentials.

## Tracking removal, account recovery and demo payout walkthrough — 2026-12-04

Campaign and click tracking are removed from the live app. Plain referral links and code-based commissions remain. Raw Shopify webhooks now live in `src/webhooks.ts`; compatibility redirects live in `src/referrals.ts`. Old click documents are retained solely for backup compatibility and are not used by reporting or order sync.

Connected affiliate profiles now expose **Generate password-reset link**, requiring owner MFA and current password. `password_resets` stores only hashed single-use tokens with a one-hour expiry. Successful resets revoke existing target-user sessions without changing MFA or roles. New links supersede older links, and disabling the affiliate invalidates pending resets. No email is sent automatically.

The owner explicitly requested **live demo data for Lance** (affiliate ID 11, code LANCE, 15% commission). The operator-only demo seed creates USD 100, 200 and 80 merchandise examples; the first two are older than the hold period and the last is current. All use reserved `demo:` identifiers and `DEMO-` public references. No Shopify purchases are created. A simulation uses a non-payable placeholder destination and requires a `DEMO-` payout reference. Real and demo commissions cannot be settled together, and simulated payouts are omitted from payment-history exports. The payout itself is left for the owner to record in the UI.

Pre-update private backup: `backups/luna-affiliates-20261204T153304Z-2072036.json`. Rollback image: `luna-affiliates:before-tracking-removal` (predates demo and reset support; do not use it to operate demo balances). Tests: 81 passed against isolated DynamoDB before the final simulation-destination adjustment; final targeted results are recorded in VERIFICATION.md.
