import './types.js';
import express, { type ErrorRequestHandler } from 'express';
import helmet from 'helmet';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { db } from './db.js';
import { authRouter, sessionMiddleware, csrfProtection } from './auth.js';
import { customerLoginRouter } from './customer-login.js';
import { applicationsRouter } from './applications.js';
import { adminRouter } from './admin.js';
import { portalRouter } from './portal.js';
import { webhookHandler } from './webhooks.js';
import { referralRouter } from './referrals.js';
import { passwordResetRouter } from './password-reset.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.set('view engine', 'ejs');
  app.set('views', path.join(projectRoot, 'views'));
  // no-referrer makes browser form POSTs send Origin: null, which our CSRF
  // origin check correctly rejects. Keep internal origins and hide external referrers.
  app.use(helmet({ referrerPolicy: { policy: 'same-origin' }, contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:'], fontSrc: ["'self'"], connectSrc: ["'self'"], formAction: ["'self'"], frameAncestors: ["'none'"], upgradeInsecureRequests: config.production ? [] : null } }, crossOriginEmbedderPolicy: false }));
  app.use('/assets', express.static(path.join(projectRoot, 'public'), { dotfiles: 'deny', maxAge: '1h', index: false }));
  app.get(['/health', '/health/'], async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try { await db.health(); res.json({ status: 'ok' }); } catch { res.status(503).json({ status: 'unavailable' }); }
  });
  app.get('/robots.txt', (_req, res) => res.type('text').send('User-agent: *\nDisallow: /\n'));
  app.post(['/webhooks/shopify', '/webhooks/shopify/'], express.raw({ type: 'application/json', limit: '2mb' }), webhookHandler);
  app.use(referralRouter);
  app.use((_req, res, next) => { res.set({ 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex, nofollow' }); next(); });
  app.use(express.urlencoded({ extended: false, limit: '32kb', parameterLimit: 100 }));
  app.use(sessionMiddleware);
  app.use(async (req, res, next) => {
    res.locals.hasDemoData = req.user ? Boolean(await db('orders').where({demo:true}).modify(q => { if (!req.user!.is_admin) q.where('affiliate_id', req.affiliate?.id ?? -1); }).first('id')) : false;
    Object.assign(res.locals, {
      demoMode: config.demoMode, commissionHoldDays: config.commissionHoldDays, publicUrl: config.publicUrl,
      formatMoney: (cents: unknown) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(Number(cents || 0) / 100),
      formatDate: (ms: unknown) => ms ? new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'America/Denver' }).format(new Date(Number(ms))) : '—',
    }); next();
  });
  app.use(csrfProtection);
  app.use(authRouter, passwordResetRouter, customerLoginRouter, applicationsRouter, adminRouter, portalRouter);
  app.use((_req, res) => res.status(404).type('text').send('Page not found. Return to the portal home page.'));
  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    if (res.headersSent) return;
    if (error?.type === 'entity.too.large') { res.status(413).type('text').send('This request is too large.'); return; }
    // SQL errors and identity-provider payloads can contain private values. Never echo them.
    console.error('Portal request failed.', { category: typeof error?.code === 'string' && /^[A-Z0-9_]{1,60}$/.test(error.code) ? error.code : 'request_error' });
    res.status(500).type('text').send('Something went wrong. Please reload and try again. If it continues, contact Luna & Lux.');
  };
  app.use(errors);
  return app;
}
export const app = createApp();
