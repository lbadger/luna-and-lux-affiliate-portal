# Luna & Lux affiliate portal

Node.js 24 / TypeScript, Express, server-rendered EJS, and DynamoDB. The portal supports affiliate applications and approval, invitations, admin-generated password-reset links, owner MFA, code-based sales reporting, order synchronization, immutable commission adjustments, and recording manual PayPal/Venmo transfers. It never sends payouts.

## Deploy on the existing server

The authorized target is `lbadger@192.168.0.20`, with application files at `~/apps/luna-affiliate-portal-node`, HTTP port 3000, and public URL `https://affiliates.lunaandlux.com`. The existing host-network Cloudflare Tunnel routes to `http://192.168.0.20:3000`; set `BIND_ADDRESS=192.168.0.20` to match. Other deployments should prefer loopback when their tunnel routes to localhost.

Create `.env` **once**, using Node 24:

```sh
node scripts/init-env.ts
```

Keep its random session/encryption secrets and restrict permissions to 0600. Review `.env.example`, set the bind address, and configure Shopify credentials privately when available. DynamoDB Local needs no AWS credentials. The local override supplies a persistent named Docker volume and a private network without publishing database ports.

```sh
sudo sh scripts/deploy.sh
sudo docker compose ps
curl http://192.168.0.20:3000/health
curl https://affiliates.lunaandlux.com/health
```

Deployment builds the Node image, starts local storage, initializes the DynamoDB table, seeds the existing code mappings, and starts web/worker with restart policies. Existing deployments must be backed up first. Do not run `docker compose down -v`.

Create the first owner using the interactive hidden password prompt:

```sh
sudo docker compose exec web npm run create-admin -- --email badger@badlox.com
```

The owner must enroll an authenticator after first login before managing affiliates. Shopify customer sign-in cannot grant owner access or approve an affiliate automatically.

## Shopify

Configure the actual `*.myshopify.com` domain and Admin API credentials according to [Shopify setup](docs/shopify.md). Until configured, the portal runs, but order synchronization is disabled and the dashboard reports this. No theme changes, webhook registrations, or invitation messages happen automatically during deployment.

After configuring credentials and required order scopes, recreate web/worker to load the environment, then explicitly install webhooks and sync as documented. Optional Shopify customer account login requires a separate client; see [customer login](docs/customer-login.md). Referral attribution setup is in [storefront attribution](docs/storefront-attribution.md).

## Storage, backups and AWS

[Database operations and migration](docs/database.md) explains consistency, durable local volumes, private JSON snapshots, restore verification, and migration to AWS DynamoDB. AWS uses the same SDK and data format; moving requires a controlled data transfer and credentials configuration. The current collection-based query model is suitable for a small program and needs access-pattern optimization before high-volume scaling.

## Development and verification

Install Node 24, run an isolated DynamoDB Local test container on loopback port 18000, then:

```sh
npm ci
npm test
npm run build
```

The tests run against actual DynamoDB Local; Shopify calls are mocked. See [verification](VERIFICATION.md) for deployment-specific results. Production credentials never belong in source control.

Known scope: password-reset links are shared manually (no SMTP delivery), no tax forms, automatic money transfers, or migration from the earlier Python/SQL package. Commission amounts use integer cents, with a default 15% rate and 30-day hold. Shopify discount codes are managed separately and are not created by seeding this portal.

## Account recovery and payout walkthroughs

An MFA-verified owner can open **Manage → Affiliates → profile → Reset their password**, confirm the current admin password, and generate a private link. Share it manually only with the verified account owner. Links expire after one hour, replace previous links, and are single use. Successful reset revokes the affiliate's existing sessions and preserves MFA. It does not change the account email or administrator roles.

The explicit operator command `node scripts/seed-payout-demo.ts --code LANCE --confirm-live-demo` creates three labeled portal-only demo orders for an active affiliate with no real orders. It is never run automatically. Two commissions are already released and one remains pending. The admin payout review labels these as simulations and requires a `DEMO-` reference; it never requires a real transfer or real payment destination. Demo payouts are excluded from payment-history CSV exports. The service rejects mixing demo and real commissions or falsely marking real earnings as a simulation. Order CSVs label demo rows. Live demonstration balances remain in the portal until explicitly cleaned up; do not treat them as earned income.
