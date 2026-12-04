# Node migration contract

Implementation: Node.js 24, TypeScript, Express 5, EJS and AWS SDK v3 DynamoDB. Deploy DynamoDB Local in Docker now; use the same repository and data format for AWS later. No SQL driver or database dependency. Never deploy the earlier Python implementation.

## Ownership
- Root: package/config/db/schema/crypto/app/server, build integration, deployment.
- auth agent: src/auth.ts, src/customer-login.ts, authentication tests/docs.
- ledger agent: src/commission.ts, tests/commission.test.ts.
- integrations agent: src/shopify.ts, src/worker.ts, src/webhooks.ts, src/referrals.ts, related tests/docs.
- UI agent: views/**, public/** (copy exact logo), frontend assets.
- admin agent: src/admin.ts, src/applications.ts, related tests.
- dashboard agent: src/portal.ts, portal tests, docs/database/deployment, Dockerfile/compose/scripts (except root runtime files).

## Common modules
`config` from ./config.js with port, nodeEnv, demoMode, publicUrl, storeUrl, dynamodb ({local, endpoint, region, table}), sessionSecret, encryptionKey (base64 32bytes), commissionHoldDays, shopifyShop, shopifyApiVersion, shopifyClientId, shopifyClientSecret, shopifyAccessToken, shopifyWebhookSecret, customerLoginEnabled, customerAccountDomain, customerClientId, customerClientSecret, customerClientType, customerRedirectUri, customerAllowedEndpointHosts.
`db` exported Knex singleton from ./db.js. `migrate(database=db)` creates schema. `encrypt(value)`/`decrypt<T>(ciphertext)` AES-256-GCM JSON; `fingerprint(string)`, `randomToken()` exported from ./crypto.js.
All timestamps *_at are milliseconds since epoch, using JS safe integers. Amounts are integer cents and rates are integer basis points. DynamoDB stores document fields with native types; existing encrypted/JSON string payloads remain compatible. Collection revision conditions and atomic TransactWriteItems serialize accounting changes; forUpdate marks a protected transaction read rather than a SQL lock. Payout manifests record settled entry IDs without rewriting ledger documents. Queries use paginated strongly consistent DynamoDB Query requests. See database.md for transaction limits, the small-program scaling boundary, and migration procedures.

## Tables (root will create these exact names)
users: id, email unique, password_hash nullable, full_name, is_admin default false, active default true, created_at
user_security: user_id PK FK, encrypted_totp_secret TEXT default '', totp_confirmed false, last_totp_step BIGINT -1
sessions: token_hash VARCHAR64 PK, user_id nullable FK, data TEXT '{}', csrf_token VARCHAR64, expires_at BIGINT, created_at BIGINT
customer_identities: id, user_id unique FK, issuer VARCHAR255, subject VARCHAR255, customer_id VARCHAR100, email VARCHAR254; unique issuer+subject
affiliates: id, user_id nullable unique FK, display_name, email, active true, commission_bps 1500, encrypted_profile TEXT '', created_at
affiliate_codes: id, affiliate_id FK, code VARCHAR40 unique
applications: id, user_id nullable unique FK, full_name, email VARCHAR150 unique, preferred_code VARCHAR40 '', encrypted_details TEXT '', status VARCHAR20 'pending', affiliate_id nullable FK, reviewed_by nullable FK, review_note TEXT '', created_at, reviewed_at nullable
invitations: id, affiliate_id FK, token_hash VARCHAR64 unique, expires_at, used_at nullable
referral_clicks (legacy backup compatibility only, no runtime collection/reporting): id VARCHAR36 PK, affiliate_id FK, code VARCHAR40, campaign VARCHAR80, visitor_hash VARCHAR64, counted true, created_at
orders: demo false, id, shopify_id VARCHAR100 unique, public_ref VARCHAR30 unique, name VARCHAR100 '', affiliate_id nullable FK, code VARCHAR40 '', currency VARCHAR3 'USD', created_at, updated_at, paid_at nullable, financial_status VARCHAR40, eligible_cents BIGINT0, total_cents BIGINT0, target_commission_cents BIGINT0, commission_bps 1500, review_reason VARCHAR500 '', cancelled false, test false, items TEXT '[]', click_id nullable VARCHAR36 FK, sync_at
payouts: demo false, id, affiliate_id FK, amount_cents BIGINT, currency VARCHAR3 'USD', reference VARCHAR150 unique, encrypted_destination TEXT, recorded_by FK, paid_at
commission_entries: id, affiliate_id FK, order_id FK, amount_cents BIGINT, available_at, reason VARCHAR200, payout_id nullable FK, created_at
audit_events: id, actor_id nullable FK, event VARCHAR100, object_id VARCHAR100 '', detail VARCHAR500 '', created_at
webhook_events: id, event_id VARCHAR150 unique, topic VARCHAR100, shopify_order_id VARCHAR100 '', status VARCHAR20 'pending', attempts integer0, error VARCHAR500 '', created_at, updated_at
sync_state: key VARCHAR100 PK, value TEXT '', updated_at
rate_limits: key VARCHAR64 PK, count integer0, window_start BIGINT, blocked_until nullable

## Request / middleware / routing
Express req.user?: User{id,email,full_name,is_admin,active,password_hash}; req.affiliate?: Affiliate row; req.portalSession: {tokenHash:string, csrfToken:string, data:Record<string,any>, userId?:number}; types in src/types.ts (root).
Auth exports async `sessionMiddleware(req,res,next)`, `requireUser`, `requireAffiliate`, `requireAdmin`, `csrfProtection`, `authRouter`, `verifyPassword(password,hash)`, `hashPassword(password)`, `rateLimit(key,limit,windowMs)`, `saveSession(req)`, `rotateSession(req,res,userId?,data?)`, `destroySession(req,res)`, `audit(actorId,event,objectId?,detail?)`.
All unsafe form POSTs globally CSRF protected except raw Shopify webhook mounted before body/session middleware at /webhooks/shopify. req portalSession exists for all HTML routes, anonymous included. res.locals has csrfToken,user,affiliate,shopifyLoginEnabled,currentPath,formatMoney(cents),formatDate(ms),error:null,success:null. Route errors via centralized generic handler. Routers root mount at '/' and export: authRouter, customerLoginRouter, adminRouter, applicationsRouter, portalRouter, referralRouter. `webhookHandler` exported integration for raw-body Shopify ingress.
Auth roles: admin must verified TOTP before admin pages (allow /security for enrollment). Pending Shopify user can /apply /application /profile? no dashboard or admin until approved. Local invite registration allowed. Shopify never auto-links by email. Payout/profile changes require current local password or recent same-identity Shopify reauth, plus existing MFA if configured.

## Views / contexts
Use EJS `include('partials/header', {title})` / footer; global locals above. Every form csrf `<input name="_csrf" value="<%= csrfToken %>">`. Generic field errors via `error` string, values object. For admin/data pages routes provide all relevant fields and UI agent coordinates directly.
Routes/views: /login(login), /login/mfa(mfa), /join/:token(join), /security(security); /apply(apply), /application(application-status); /(dashboard), /orders(orders), /links(links), /profile(profile), /payouts(payouts); /manage(admin-overview), /manage/affiliates(admin-affiliates), /manage/affiliates/:id(admin-affiliate), /manage/applications(admin-applications), /manage/applications/:id(admin-application), /manage/payouts(admin-payouts), /manage/payouts/:id(admin-payout-detail). /logout POST.
Commission service API: reconcileOrder(snapshot,database=db); balance(affiliateId,database=db); recordPayout({affiliateId,actorId,reference,expectedCents,destinationFingerprint},database=db). Snapshot snake_case mirrors orders plus discount_codes:string[], items:object[]. Return balance keys earned_cents,pending_cents,available_cents,paid_cents,adjustments_cents. recordPayout independently verifies actor admin. Never actually sends money.

## Validation
Tests use the Node test runner with tsx and real DynamoDB Local. Configure NODE_ENV=test, DYNAMODB_LOCAL=true and DYNAMODB_ENDPOINT=http://127.0.0.1:18000. Each file process creates and removes only its generated local test table. Use supertest for HTTP tests and independent SDK clients for concurrency tests. Never run tests against the live table or AWS. No real Shopify mutations or external messages. A feature is not live until verified on the deployment server.

Password recovery: `password_resets` holds user_id, unique token_hash, created_at, expires_at and used_at. Admin creation requires the existing MFA guard and current password; use revokes the user's sessions and retains MFA. Tokens are never logged or stored in plaintext. Expired records are cleaned after 30 days.

Demo orders use demo=true and reserved demo: source IDs. Demo payouts use demo=true and DEMO- references; they cannot combine with real order entries, cannot send money, and are excluded from payment-history exports. Demo order rows remain visible and labeled in portal reports and order CSVs.
