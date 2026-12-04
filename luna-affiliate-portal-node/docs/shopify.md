# Shopify connection

The portal's Node.js server uses the Shopify Admin GraphQL API, pinned to 2026-10. Affiliates never receive API credentials and never receive buyer names, addresses, email addresses, or payment details. Their order references are random portal identifiers, independent of the store's sequential order count.

Set `SHOPIFY_SHOP` to the permanent `*.myshopify.com` store domain. Supply either `SHOPIFY_CLIENT_ID` plus `SHOPIFY_CLIENT_SECRET` for Shopify's client credentials grant, or an existing server-only `SHOPIFY_ACCESS_TOKEN`. The client credentials grant requires an app and store in the same organization; this is distinct from Shopify customer-account sign-in. Configure `SHOPIFY_WEBHOOK_SECRET` if the active webhook signing secret differs from the app client secret. Store credentials only in your private server environment.

Grant `read_orders`. Approve `read_all_orders` when you need history and refunds for orders created more than 60 days ago. The app reads order timestamps, discount codes, net line totals, refund discrepancies, disputes, currency, and optional click attribution. It does not modify Shopify products, inventory, discounts, themes, orders or payouts. Creating/approving a portal affiliate only maps a code; the owner must separately confirm that the corresponding Shopify discount exists and provides the intended 10% customer discount.

The `web` and `worker` services share the configured DynamoDB table. Configure your public HTTPS hostname, then subscribe the app to the following HTTPS webhook topics at `PUBLIC_URL/webhooks/shopify`: `orders/create`, `orders/paid`, `orders/updated`, `orders/cancelled`, `orders/delete`, `refunds/create`, and `app/uninstalled`. The operator-only `installWebhooks()` method is available to the CLI; it reads current subscriptions before creating missing ones. Do not expose the registration method to affiliates. The public URL must be reachable from Shopify; a LAN-only IP cannot receive Shopify webhooks.

Receipt verifies the HMAC over the original raw request bytes, store domain, topic, and delivery ID. Only the topic and order ID are stored, not the webhook's customer payload. Duplicates acknowledge the existing queue entry. Database failures return an error so Shopify can retry. The worker fetches an authoritative complete order snapshot before calculating anything. Signed payload money is deliberately not used for commission calculations.

A worker handles durable deliveries and polls updated orders every five minutes, with overlap and a checkpoint committed only after a complete sweep. It uses a lease to prevent competing polls. Retries are bounded and safe messages appear in the owner dashboard. Uninstallation disables syncing and payout recording. Deleted or inaccessible orders retain the accounting ledger and receive a payout review hold. After reinstalling, verify credentials and scopes, clear `shopify_disabled` with a controlled database/CLI operation, and complete a successful sync before paying.

Commission is 15% of remaining merchandise after discounts and item refunds, excluding shipping, tax and gift cards. The rate is frozen at first attribution. Currency is the shop currency; non-USD orders require review. Ambiguous affiliate codes, disputed payments, inconsistent refund allocations, and test orders are held or excluded. Shopify has no `paidAt` field; the configurable hold starts when this portal first observes a paid order, including imported history. Refunds create signed ledger adjustments, including debt against a previously recorded payout. Payout recording marks a transfer you already made in PayPal/Venmo; it does not send money.

The optional storefront click snippet is documented in [storefront-attribution.md](storefront-attribution.md). Campaign click analytics work from `/r/CODE?campaign=NAME`; click-to-sale attribution needs the cart attribute integration on every checkout path. Actual coupon codes, not click IDs, determine commission ownership.

Before enabling payouts, verify a real paid order, a partial refund, a cancellation, a test order, code switching, every checkout path, and replayed webhooks. The deployed store's initial connection, webhook registration and automatic order sync were verified on 2026-12-04; see [verification](../VERIFICATION.md). Credentials are private server configuration and are never included in this package.

Official references checked for this implementation:
- [LineItem net merchandise field](https://shopify.dev/docs/api/admin-graphql/2026-10/objects/LineItem#field-LineItem.fields.priceAfterAllDiscountsBeforeTaxesSet)
- [Verify webhook deliveries](https://shopify.dev/docs/apps/build/webhooks/verify-deliveries)
- [Webhook delivery headers](https://shopify.dev/docs/apps/build/webhooks/delivery-structure)
- [Client credentials grant](https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens/client-credentials-grant)
