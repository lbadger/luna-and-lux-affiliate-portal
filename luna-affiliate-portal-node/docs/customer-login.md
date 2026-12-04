# Shopify customer login

The Node.js/TypeScript portal can use the same customer identity as Luna & Lux's Shopify storefront. Customer login is separate from Shopify merchant/staff login. Portal administration retains its own password and authenticator requirement.

This optional integration is disabled until configured. No live Shopify configuration was changed. The Node portal uses DynamoDB Local now and the same AWS SDK/data format for a later AWS DynamoDB migration. It stores applications, clicks, commissions, refunds, payouts, audit records and sessions there. Shopify remains the source of orders, products and discount data.

## Configure the Shopify client

1. Enable current Shopify Customer accounts, not legacy accounts.
2. Configure the Headless channel's Customer Account API client as **confidential** for the server-hosted portal. This does not replace the Online Store theme.
3. Grant the customer profile permissions needed for `customer { id emailAddress { emailAddress } }`, including Shopify's applicable protected-customer-data requirements.
4. Register the exact deployed HTTPS callback, such as `https://affiliates.lunaandlux.com/login/shopify/callback`. Use your actual domain and exactly match the trailing slash convention.
5. Set the server environment below. Customer Account API credentials are separate from the Admin API credentials used to import orders.
6. Inspect the store's `/.well-known/openid-configuration` and `/.well-known/customer-account-api` responses. Allowlist the exact hostnames returned for issuer, authorization, token, JWKS and GraphQL endpoints. Do not use wildcards.

```dotenv
SHOPIFY_CUSTOMER_LOGIN_ENABLED=true
SHOPIFY_CUSTOMER_ACCOUNT_DOMAIN=lunaandlux.com
SHOPIFY_CUSTOMER_CLIENT_TYPE=confidential
SHOPIFY_CUSTOMER_CLIENT_ID=YOUR_CUSTOMER_ACCOUNT_CLIENT_ID
SHOPIFY_CUSTOMER_CLIENT_SECRET=YOUR_CUSTOMER_ACCOUNT_CLIENT_SECRET
SHOPIFY_CUSTOMER_REDIRECT_URI=https://affiliates.lunaandlux.com/login/shopify/callback
# Examples: verify these exact hosts from your store's discovery responses.
SHOPIFY_CUSTOMER_ALLOWED_ENDPOINT_HOSTS=shopify.com,account.lunaandlux.com
```

A public client is also supported with `SHOPIFY_CUSTOMER_CLIENT_TYPE=public` and no client secret; it uses PKCE S256. Shopify app clients configured through `customer_authentication` are public clients and require their own customer-read scopes/configuration. Do not mix their app client ID with confidential storefront-client settings.

The portal uses the documented `openid email customer-account-api:full` authorization scopes, discovers endpoint paths, and requests only customer ID/email. All access, refresh and ID tokens are discarded after server-side identity verification. The Customer Account API exposes a buyer's own orders; affiliate-referred orders still come through the separate backend Admin API integration.

## Account boundaries

- A new Shopify identity creates a nonadministrator portal user with no local password. It can apply, but sales and commissions remain unavailable until owner approval.
- Issuer and subject identify the account, with customer ID checked on subsequent logins. Email alone never claims an existing local affiliate or administrator. If that email already belongs to another user, the new user's login email stays null; the actual Shopify email is retained in its separate identity record.
- An existing unclaimed affiliate can use `/login/shopify?invite=TOKEN`. The valid invitation, authenticated customer email and active unclaimed affiliate must match. The invitation is consumed in the same transaction as assignment.
- Enrolled portal TOTP is still required after Shopify login. Administrator identities cannot sign in through this customer route.
- State, nonce and public-client PKCE verifier stay in server-side sessions. Callback state is consumed under a database lock. Signature, issuer, audience, expiry, nonce and optional access-token hash are checked. Session cookies rotate at authentication boundaries and are HTTP-only, SameSite=Lax and secure in production.
- Profile changes require the local password or a recent same-identity Shopify authorization check, plus any enrolled portal MFA. `/login/shopify?reauth=1` performs that check and returns to `/profile`.

The Shopify reauthorization check proves a current Shopify session. It does **not** guarantee a fresh one-time code prompt or constitute an independent second factor; the documented API does not establish forced `prompt=login`/`max_age` behavior here. Portal logout ends the portal session, not the customer's Shopify shopping session.

## Deployment verification

Live OAuth requires the actual HTTPS callback and credentials. Verify a new applicant, an invited approved affiliate, a wrong-email invitation, a repeated callback, a configured authenticator and same-identity profile reauthentication. Confirm pending customers cannot access sales/payout/admin pages. Automated tests use signed test tokens and isolated DynamoDB Local tables; they do not establish that the live store's client configuration is correct.

Official references:

- [Customer Account API authentication and discovery](https://shopify.dev/docs/api/customer/latest)
- [Enable customer accounts and configure a Headless client](https://shopify.dev/docs/storefronts/headless/building-with-the-customer-account-api/getting-started)
- [Customer email fields and access requirements](https://shopify.dev/docs/api/customer/latest/objects/CustomerEmailAddress)
- [Metaobject limits](https://shopify.dev/docs/apps/build/metaobjects/metaobject-limits)
- [Admin API rate limits](https://shopify.dev/docs/apps/build/apis/graphql-admin/rate-limits)

The identity GraphQL query was validated against Shopify Customer Account API 2026-10 during the preceding implementation and is unchanged in this TypeScript port.
