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

Remaining: owner completes authenticator enrollment; live Shopify app credentials/scopes, webhook installation, real order/refund sync and optional customer-account login. Shopify calls in tests are mocked. AWS-hosted deployment, IAM policy, PITR and production-volume scale have not been tested. The current collection-based query strategy is intended for a small program; its scaling limitations and AWS migration procedure are documented in `docs/database.md`.

## Form verification regression fix

Changed the page referrer policy to `same-origin` to prevent browser form POSTs losing their Origin under `no-referrer`. Retained token and origin enforcement. Full suite: 78 passed, zero failed; TypeScript build passed. Verified public `/login` and `/apply` headers and same-origin form submissions reach normal field validation; cross-origin requests remain 403. Users must refresh pages loaded before this update.

## Owner-assigned codes and campaign-only analytics

Clean `npm ci`, full suite (80 passed), final focused application/analytics/render suite (18 passed, including the additional owner-only code assignment regression), TypeScript build and production Docker build passed. Tests cover ignoring submitted preferred codes, blank owner approval defaults even for legacy applications, required owner assignment, direct everyday URLs, campaign-only analytics and preservation of code-attributed sales/commissions.

Live HTTPS checks passed after recreating only web: health 200, `/apply` has no preferred-code input, same-origin referrer policy preserved, everyday helper produces `https://lunaandlux.com?ref=lance`, legacy bare redirects set no portal/analytics cookie or campaign parameters, and campaign prefetch retains its campaign label without recording a click. Click count remained unchanged by these checks; no live test accounts, applications or orders were created.
