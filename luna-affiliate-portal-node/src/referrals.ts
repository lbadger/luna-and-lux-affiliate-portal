import { Router } from 'express';
import { db } from './db.js';
import { config } from './config.js';

export const referralRouter = Router();
// Preserve previously shared URLs as plain redirects. Query parameters are ignored;
// this route runs before session middleware and never writes analytics or cookies.
referralRouter.get('/r/:code', async (req, res) => {
  const code = String(req.params.code).toUpperCase();
  if (!/^[A-Z0-9_-]{1,40}$/.test(code)) { res.sendStatus(404); return; }
  const mapped = await db('affiliate_codes as c').join('affiliates as a', 'a.id', 'c.affiliate_id')
    .where({ 'c.code': code, 'a.active': true }).select('c.code').first();
  if (!mapped) { res.sendStatus(404); return; }
  const target = new URL(config.storeUrl);
  target.searchParams.set('ref', mapped.code);
  res.set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer').redirect(302, target.toString());
});
