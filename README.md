# Luna & Lux affiliate portal

The Node.js 24 / TypeScript application lives in [luna-affiliate-portal-node](luna-affiliate-portal-node/).

It includes affiliate applications with owner-assigned codes, private account invitations, owner MFA, everyday referral links, code-based sales reporting, and commission accounting. Storage uses a persistent DynamoDB Local Docker container, with a documented migration path to AWS DynamoDB.

Start with the [application README](luna-affiliate-portal-node/README.md) for setup and deployment, the [handoff](luna-affiliate-portal-node/CODEX_HANDOFF.md) for current deployment state, and the [verification notes](luna-affiliate-portal-node/VERIFICATION.md) for test results.

Run application commands from its directory:

```sh
cd luna-affiliate-portal-node
npm ci
# Tests require an isolated DynamoDB Local instance on loopback port 18000.
npm test
npm run build
```

Private environment files, initial passwords, database backups, dependencies, and generated builds are excluded from source control.
