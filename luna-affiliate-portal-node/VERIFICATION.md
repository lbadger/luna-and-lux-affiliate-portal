# Verification — DynamoDB version 3.0.0

Verified 2026-12-03 America/Denver (2026-12-04 UTC).

- Node 24 clean dependency installation and TypeScript build passed; npm reported zero known vulnerabilities at installation time.
- All 68 existing behavioral tests passed using actual DynamoDB Local. These cover passwords, MFA, signed identity tokens, sessions/CSRF, approval, tenant isolation, accounting, tracking, Shopify normalization/webhooks, reports and Express/EJS rendering.
- Nine DynamoDB-specific tests passed using real SDK clients: concurrent duplicate order delivery, duplicate payout attempts, refund/payout race, payout covering 121 entries, rate-limit concurrency, Query pagination beyond 1 MB, oversized transaction rollback, constraints/rollback, and portable snapshot restoration with ID counters.
- One initial new-test failure was an assertion-helper mismatch with a thenable query; corrected to await the query, and all nine storage tests passed on rerun. The application behavior was not bypassed or mocked.
- Node 24 production Docker image built successfully on the deployment server.
- DynamoDB Local runs with a persistent named volume and private network; its database port is not published.
- Actual HTTPS health/login, owner authentication, mandatory MFA enrollment redirect, Secure/HttpOnly cookies, no-store responses, CSS and logo were verified through the existing Cloudflare Tunnel.
- Restarting the DynamoDB container retained the owner and ten affiliate code mappings. No synthetic orders or payout records were inserted into the live table.
- First private checksummed snapshot created using the server backup helper.

Remaining: owner completes authenticator enrollment if not already done; controlled Shopify order/refund lifecycle and optional customer-account login. Initial live Shopify connection and synchronization were subsequently verified below. Shopify calls in automated tests are mocked. AWS-hosted deployment, IAM policy, PITR and production-volume scale have not been tested. The current collection-based query strategy is intended for a small program; its scaling limitations and AWS migration procedure are documented in `docs/database.md`.

## Form verification regression fix

Changed the page referrer policy to `same-origin` to prevent browser form POSTs losing their Origin under `no-referrer`. Retained token and origin enforcement. Full suite: 78 passed, zero failed; TypeScript build passed. Verified public `/login` and `/apply` headers and same-origin form submissions reach normal field validation; cross-origin requests remain 403. Users must refresh pages loaded before this update.

## Owner-assigned codes and campaign-only analytics

Clean `npm ci`, full suite (80 passed), final focused application/analytics/render suite (18 passed, including the additional owner-only code assignment regression), TypeScript build and production Docker build passed. Tests cover ignoring submitted preferred codes, blank owner approval defaults even for legacy applications, required owner assignment, direct everyday URLs, campaign-only analytics and preservation of code-attributed sales/commissions.

Live HTTPS checks passed after recreating only web: health 200, `/apply` has no preferred-code input, same-origin referrer policy preserved, everyday helper produces `https://lunaandlux.com?ref=lance`, legacy bare redirects set no portal/analytics cookie or campaign parameters, and campaign prefetch retains its campaign label without recording a click. Click count remained unchanged by these checks; no live test accounts, applications or orders were created.

## Live Shopify connection — 2026-12-04

Verified app installation, client-credentials authentication, granted `read_orders`, and successful normalization of a real USD order using API `2026-10`. Backed up the database before recreating web/worker with the new environment. Automatic initial sync succeeded: four stored orders, zero affiliate-attributed orders, empty last-error state, and a current worker heartbeat. All seven required webhook subscriptions were created. Public HTTPS health returned 200; a correctly signed request with an intentionally invalid order ID reached payload validation (400), while an invalid signature returned 401. Neither check created a webhook queue event. No application code changed in this connection step.

`read_all_orders` is not granted; older-order/refund access remains limited and the dashboard reports this. Actual Shopify delivery, controlled refunds/cancellations, remain separate integration checks.

## Tracking removal, admin password resets and live demo walkthrough — 2026-12-04

Clean dependency installation and TypeScript builds passed. The complete suite passed all 81 tests, including admin-only reset generation, current-password/MFA/CSRF enforcement, reset expiry/replacement/single use, concurrent redemption, session revocation and MFA preservation. After allowing a simulation-only payout destination, 29 targeted admin/accounting/render tests passed, including continued rejection of missing destinations for real payouts, mixed real/demo balances and falsely simulated real payouts. The reduced Shopify order query passed validation against API 2026-10.

Production images built and web/worker were deployed after a private database backup. Live HTTPS health, public forms, versioned JavaScript without campaign code, untracked legacy redirects with no cookies or click writes, and invalid password-reset link rejection passed. A real Shopify order read and valid/invalid webhook signature checks still passed; synchronization reported no errors. An old cached JavaScript response was detected during verification; the page now references `/assets/app.js?v=20261204-2`, which was fetched and verified through Cloudflare.

At the owner's explicit request, three portal-only demo orders were added to Lance (ID 11, code LANCE): USD 100 and 200 with released commissions, and USD 80 still pending. Verified balance: USD 57 earned, USD 45 available, USD 12 pending, USD 0 paid. No Shopify purchase was created, no live password was changed, no reset/invitation message was sent, and no live payout was recorded. The owner can complete the simulated payout at `/manage/payouts/11`; it is labeled, uses a non-payable simulation destination, and is excluded from payment-history exports.
