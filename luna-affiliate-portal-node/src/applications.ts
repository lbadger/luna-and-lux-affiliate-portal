import { Router } from 'express';
import { db } from './db.js';
import { config } from './config.js';
import { encrypt, decrypt, fingerprint } from './crypto.js';
import { requireAdmin, rateLimit, saveSession, createInvitation } from './auth.js';
import { AdminInputError, commissionBps, validCode, validEmail, isDuplicate, searchPattern } from './admin.js';
import type { User } from './types.js';

export const applicationsRouter = Router();
const text = (v: unknown, max: number) => typeof v === 'string' ? v.trim().slice(0, max) : '';
const checked = (v: unknown) => ['on', 'true', '1'].includes(String(v));
const cleanValues = (body: any) => ({ full_name: text(body.full_name, 150), email: text(body.email, 150), phone: text(body.phone, 40), instagram: text(body.instagram, 100), tiktok: text(body.tiktok, 100), youtube: text(body.youtube, 250), promotion_plan: text(body.promotion_plan, 2000), accepted_terms: checked(body.accepted_terms) });
const applyContext = (values: any = {}, error: string | null = null) => ({ values, error, termsHoldDays: config.commissionHoldDays });
async function accountApplicationEmail(user: User | undefined): Promise<string | null> {
  if (!user) return null;
  const identity = await db('customer_identities').where({ user_id: user.id }).first();
  // A separate Shopify principal can intentionally have users.email = NULL when
  // a local account already uses that email. Trust its verified identity record.
  return identity ? String(identity.email || '') : user.email || '';
}

applicationsRouter.get('/apply', async (req, res) => res.render('apply', applyContext({ email: await accountApplicationEmail(req.user) || '', full_name: req.user?.full_name || '' })));
applicationsRouter.post('/apply', async (req, res) => {
  const values = cleanValues(req.body);
  if (text(req.body.website, 200)) {
    req.portalSession.data.applicationReceipt = true;
    await saveSession(req);
    return res.redirect('/application');
  }
  if (await rateLimit(`apply-ip:${fingerprint(req.ip || '')}`, 5, 60 * 60_000)) return res.status(429).render('apply', applyContext(values, 'Too many applications from this connection. Please try again later.'));
  try {
    if (!values.full_name) throw new AdminInputError('Enter your full name.');
    const accountEmail = await accountApplicationEmail(req.user);
    if (req.user && !accountEmail) throw new AdminInputError('Your signed-in account needs a verified email address before you can apply. Update your account email and sign in again.');
    const email = validEmail(accountEmail === null ? values.email : accountEmail);
    values.email = email;
    if (!values.promotion_plan) throw new AdminInputError('Tell us how you would like to share Luna & Lux.');
    if (!values.accepted_terms) throw new AdminInputError('Please acknowledge the affiliate program details.');
    if (values.youtube) {
      let url: URL;
      try { url = new URL(values.youtube); } catch { throw new AdminInputError('Enter a valid HTTPS YouTube or social profile URL.'); }
      if (url.protocol !== 'https:' || url.username || url.password) throw new AdminInputError('Social profile URLs must use HTTPS.');
    }
    if (req.user?.is_admin) throw new AdminInputError('Use your admin area to create affiliate profiles.');
    if (await rateLimit(`apply-email:${fingerprint(email)}`, 3, 24 * 60 * 60_000)) {
      req.portalSession.data.applicationReceipt = true;
      await saveSession(req);
      return res.redirect('/application');
    }
    const existing = await db('applications').where({ email }).first();
    if (!existing) {
      const details = { phone: values.phone, instagram: values.instagram, tiktok: values.tiktok, youtube: values.youtube, promotion_plan: values.promotion_plan, accepted_terms: true, terms_version: '2026-12-portal-v2' };
      try {
        const result = await db('applications').insert({ user_id: req.user?.id || null, full_name: values.full_name, email, encrypted_details: encrypt(details), status: 'pending', affiliate_id: null, reviewed_by: null, review_note: '', created_at: Date.now(), reviewed_at: null });
        req.portalSession.data.applicationId = Number(result[0]);
      } catch (error) { if (!isDuplicate(error)) throw error; }
    } else if (req.user && Number(existing.user_id) === req.user.id) {
      req.portalSession.data.applicationId = Number(existing.id);
    }
    // A duplicate email never changes or links an existing application/account.
    req.portalSession.data.applicationReceipt = true;
    await saveSession(req);
    return res.redirect('/application');
  } catch (error) {
    if (!(error instanceof AdminInputError)) throw error;
    return res.status(400).render('apply', applyContext(values, error.message));
  }
});

applicationsRouter.get('/application', async (req, res) => {
  let application: any = null;
  if (req.user) application = await db('applications').where({ user_id: req.user.id }).first();
  else if (Number.isSafeInteger(req.portalSession.data.applicationId)) application = await db('applications').where({ id: req.portalSession.data.applicationId, user_id: null }).first();
  if (!application && !req.portalSession.data.applicationReceipt) return res.redirect('/apply');
  // Public status never exposes the owner's internal review note or payout details.
  const visible = application ? { status: application.status, full_name: application.full_name, created_at: application.created_at, reviewed_at: application.reviewed_at } : null;
  return res.render('application-status', { application: visible, genericReceipt: !visible });
});

applicationsRouter.use('/manage/applications', requireAdmin);
applicationsRouter.get('/manage/applications', async (req, res) => {
  const q = text(req.query.q, 100), statusFilter = ['pending', 'approved', 'rejected'].includes(String(req.query.status)) ? String(req.query.status) : 'pending';
  const query = db('applications').where({ status: statusFilter }).modify(builder => {
    if (q) builder.where(function () { const needle = searchPattern(q); this.whereSearch(['full_name', needle]).orWhereSearch(['email', needle]); });
  });
  const total = Number((await query.clone().count('* as n').first())?.n || 0), pageCount = Math.max(1, Math.ceil(total / 25)), page = Math.max(1, Math.min(pageCount, Number.parseInt(String(req.query.page || '1'), 10) || 1));
  const applications = await query.orderBy('created_at', 'desc').limit(25).offset((page - 1) * 25);
  const counts = { pending: 0, approved: 0, rejected: 0 };
  for (const row of await db('applications').groupBy('status').select('status').count('* as n')) if (row.status in counts) counts[row.status as keyof typeof counts] = Number(row.n);
  res.render('admin-applications', { applications, q, statusFilter, page, pageCount, total, counts });
});

async function applicationContext(application: any, extra: any = {}) {
  const details = application.encrypted_details ? decrypt(application.encrypted_details) : {};
  const affiliates = await db('affiliates').orderBy('display_name').select('id', 'display_name', 'email', 'user_id');
  for (const affiliate of affiliates) {
    const code = await db('affiliate_codes').where({ affiliate_id: affiliate.id }).orderBy('code').first();
    affiliate.code = code?.code || '';
  }
  return { application, details, affiliates, values: { display_name: application.full_name, commission_percent: 15, code: '', existing_affiliate_id: '', review_note: application.review_note }, inviteUrl: null, error: null, success: null, ...extra };
}
applicationsRouter.get('/manage/applications/:id', async (req, res) => {
  const application = await db('applications').where({ id: Number(req.params.id) }).first();
  if (!application) return res.status(404).send('Application not found.');
  res.render('admin-application', await applicationContext(application));
});

applicationsRouter.post('/manage/applications/:id', async (req, res) => {
  let application = await db('applications').where({ id: Number(req.params.id) }).first();
  if (!application) return res.status(404).send('Application not found.');
  try {
    const action = text(req.body.action, 20), note = text(req.body.review_note, 2000);
    if (!['approve', 'reject'].includes(action)) throw new AdminInputError('Choose approve or reject.');
    const outcome = await db.transaction(async trx => {
      const current = await trx('applications').where({ id: application.id }).forUpdate().first();
      if (current.status !== 'pending') throw new AdminInputError('This application has already been reviewed.');
      let affiliateId: number | null = null, needsInvitation = false;
      if (action === 'approve') {
        const user = current.user_id ? await trx('users').where({ id: current.user_id }).first() : null;
        if (current.user_id && (!user || user.is_admin || !user.active)) throw new AdminInputError('The applicant account needs review before approval.');
        if (current.user_id && await trx('affiliates').where({ user_id: current.user_id }).first()) throw new AdminInputError('This account is already linked to an affiliate.');
        const selectedId = Number(req.body.existing_affiliate_id || 0);
        let affiliate: any;
        if (selectedId) {
          if (!Number.isSafeInteger(selectedId) || selectedId < 1) throw new AdminInputError('Select a valid existing affiliate.');
          affiliate = await trx('affiliates').where({ id: selectedId }).forUpdate().first();
          if (!affiliate || !affiliate.active) throw new AdminInputError('Choose an active affiliate profile.');
          if (affiliate.user_id) throw new AdminInputError('That affiliate already has an account. Use account recovery instead of a new application.');
          if (!await trx('affiliate_codes').where({ affiliate_id: selectedId }).first()) throw new AdminInputError('This profile needs a Shopify discount code before approval.');
          if (affiliate.email && affiliate.email.toLowerCase() !== current.email.toLowerCase()) throw new AdminInputError('The selected affiliate has a different email. Verify and update the profile before linking it.');
          affiliateId = selectedId;
        } else {
          const code = validCode(req.body.code), name = text(req.body.display_name, 100), rate = commissionBps(req.body.commission_percent || '15');
          if (!name) throw new AdminInputError('Enter the affiliate display name.');
          if (!checked(req.body.shopify_code_confirmed)) throw new AdminInputError('Confirm that the matching 10% Shopify code is ready before approving.');
          if (await trx('affiliate_codes').where({ code }).first()) throw new AdminInputError('That code is already assigned. Select the existing affiliate profile instead.');
          if (await trx('affiliates').where({ email: current.email }).first()) throw new AdminInputError('That email already belongs to an affiliate. Select the matching profile instead.');
          const inserted = await trx('affiliates').insert({ user_id: null, display_name: name, email: current.email, active: true, commission_bps: rate, encrypted_profile: '', created_at: Date.now() });
          affiliateId = Number(inserted[0]);
          await trx('affiliate_codes').insert({ affiliate_id: affiliateId, code });
          affiliate = { id: affiliateId, encrypted_profile: '' };
        }
        const applicationDetails: Record<string, any> = current.encrypted_details ? decrypt(current.encrypted_details) : {};
        const profile: Record<string, any> = affiliate.encrypted_profile ? decrypt(affiliate.encrypted_profile) : {};
        Object.assign(profile, { full_name: current.full_name, phone: applicationDetails.phone || '', instagram: applicationDetails.instagram || '', tiktok: applicationDetails.tiktok || '', youtube: applicationDetails.youtube || '' });
        await trx('affiliates').where({ id: affiliateId }).update({ user_id: current.user_id || null, email: current.email, encrypted_profile: encrypt(profile) });
        needsInvitation = !current.user_id;
      }
      await trx('applications').where({ id: current.id }).update({ status: action === 'approve' ? 'approved' : 'rejected', affiliate_id: affiliateId, reviewed_by: req.user!.id, review_note: note, reviewed_at: Date.now() });
      await trx('audit_events').insert({ actor_id: req.user!.id, event: action === 'approve' ? 'application_approved' : 'application_rejected', object_id: String(current.id), detail: '', created_at: Date.now() });
      return { affiliateId, needsInvitation };
    });
    application = await db('applications').where({ id: application.id }).first();
    let inviteUrl: string | null = null;
    let success = action === 'approve' ? 'Application approved. The affiliate can now access their account.' : 'Application rejected. No affiliate access was granted.';
    if (outcome.needsInvitation && outcome.affiliateId) {
      try { inviteUrl = `${config.publicUrl}/join/${await createInvitation(outcome.affiliateId, req.user!.id)}`; success = 'Application approved. Copy the invitation below and send it to the affiliate.'; }
      catch { success = 'Application approved. Open the affiliate profile to generate an invitation. No message has been sent.'; }
    }
    return res.render('admin-application', await applicationContext(application, { inviteUrl, success }));
  } catch (error) {
    if (!(error instanceof AdminInputError) && !isDuplicate(error)) throw error;
    return res.status(400).render('admin-application', await applicationContext(application, { values: { ...req.body, review_note: text(req.body.review_note, 2000) }, error: isDuplicate(error) ? 'That account or code is already assigned. Review the existing affiliate first.' : (error as Error).message }));
  }
});
