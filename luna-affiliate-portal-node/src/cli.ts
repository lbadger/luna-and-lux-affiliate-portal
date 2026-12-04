import './types.js';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { db, migrate } from './db.js';
import { config } from './config.js';
import { hashPassword, audit } from './auth.js';
import { ShopifyClient } from './shopify.js';
import { syncShopify } from './worker.js';

const args = process.argv.slice(2);
function argument(name: string) { const i = args.indexOf(name); return i < 0 ? '' : args[i + 1] || ''; }
async function secretPrompt(question: string) {
  if (!process.stdin.isTTY) throw new Error('Use an interactive terminal to enter the owner password.');
  const silent = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  process.stdout.write(question);
  const input = createInterface({ input: process.stdin, output: silent, terminal: true });
  try { return await input.question(''); } finally { input.close(); process.stdout.write('\n'); }
}
async function seed() {
  const names = ['Skyla', 'Holly', 'Tori', 'Maddie', 'Anna', 'Katie', 'Fitcon', 'Misty', 'Lisa', 'Jennie'];
  for (const name of names) await db.transaction(async trx => {
    const code = name.toUpperCase();
    if (await trx('affiliate_codes').where({ code }).first()) return;
    const ids = await trx('affiliates').insert({ display_name: name, email: '', commission_bps: 1500, active: true, created_at: Date.now() });
    await trx('affiliate_codes').insert({ affiliate_id: Number(ids[0]), code });
  });
  console.log('Existing affiliate code mappings seeded. No Shopify discounts or orders were changed.');
}
try {
  switch (args[0]) {
    case 'migrate': await migrate(); console.log('Database migrations complete.'); break;
    case 'seed': await seed(); break;
    case 'create-admin': {
      let email = argument('--email').trim().toLowerCase();
      if (!email) {
        if (!process.stdin.isTTY) throw new Error('Supply --email and use an interactive terminal.');
        const input = createInterface({ input: process.stdin, output: process.stdout });
        try { email = (await input.question('Owner email: ')).trim().toLowerCase(); } finally { input.close(); }
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new Error('Enter a valid owner email.');
      if (await db('users').where({ email }).first()) throw new Error('That email is already registered. No account was modified.');
      const password = await secretPrompt('Owner password (12+ characters, hidden): ');
      if (password !== await secretPrompt('Confirm password: ')) throw new Error('Passwords did not match.');
      const ids = await db('users').insert({ email, full_name: 'Luna & Lux owner', password_hash: await hashPassword(password), is_admin: true, active: true, created_at: Date.now() });
      await audit(Number(ids[0]), 'owner_created', String(ids[0]));
      console.log(`Owner created. Sign in at ${config.publicUrl}/login and enroll an authenticator before managing affiliates.`);
      break;
    }
    case 'sync': await syncShopify({ ...(argument('--days') ? { days: Number(argument('--days')) } : {}), full: args.includes('--full') }); console.log('Shopify sync complete.'); break;
    case 'install-webhooks':
      if (!args.includes('--confirm')) throw new Error('Use install-webhooks --confirm to register the app callbacks in Shopify.');
      await new ShopifyClient().installWebhooks(`${config.publicUrl}/webhooks/shopify`);
      console.log('Shopify webhook registration complete.'); break;
    default: throw new Error('Use migrate, seed, create-admin [--email address], sync [--full], or install-webhooks --confirm.');
  }
} catch (error) {
  const known = error instanceof Error && !('sql' in error) && !('sqlMessage' in error);
  console.error(known ? error.message : 'Command failed. Check database connectivity and configuration; no credentials are printed.');
  process.exitCode = 1;
} finally { await db.destroy(); }
