# Luna & Lux affiliate platform

Read CODEX_HANDOFF.md before continuing. Keep Node.js and TypeScript. The owner selected a persistent DynamoDB Local Docker container now, with a later move to AWS DynamoDB. Do not restore MariaDB, MySQL, SQLite or Knex dependencies. Preserve the same DynamoDB data format across local and AWS deployments.

Deployment is authorized to `lbadger@192.168.0.20` from the user's local network. Use an isolated application directory, port **3000**, public origin **https://affiliates.lunaandlux.com**, and their existing Cloudflare Tunnel. Inspect the server before changes, preserve existing services and secrets, and verify actual deployment before reporting it live.

The source contains no production credentials. Do not print or commit secrets. Use secure local configuration and standard SSH host verification. The user prefers action and concise updates. Ask only for necessary missing server/database/app configuration, not repeated permission for the work already requested.

Keep money in integer cents; never rewrite paid ledger entries. Refunds become adjustments. Every affiliate can access only their own records. Administrator access requires MFA. Shopify customer sign-in alone does not approve an affiliate or grant staff access. No email-based account auto-linking. Payout actions record completed manual transfers and must never send funds.

Run `npm ci`, `npm test`, and `npm run build` with Node 24. Tests use isolated DynamoDB Local tables and mocked Shopify network responses; use only the separate local test endpoint. Verify concurrent accounting and restart persistence. Production Shopify configuration remains a separate deployment check. Keep code and deployment documentation in sync.
