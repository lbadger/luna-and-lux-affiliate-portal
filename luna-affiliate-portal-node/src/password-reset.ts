import { Router } from 'express';
import { randomBytes } from 'node:crypto';
import { db } from './db.js';
import { fingerprint } from './crypto.js';
import { hashPassword, rateLimit, rotateSession } from './auth.js';

export class PasswordResetError extends Error {}

export async function createPasswordReset(affiliateId: number, actorId: number): Promise<string> {
  const raw = randomBytes(32).toString('hex'), now = Date.now();
  await db.transaction(async trx => {
    const actor = await trx('users').where({id:actorId,is_admin:true,active:true}).first();
    const affiliate = await trx('affiliates').where({id:affiliateId,active:true}).first();
    const user = affiliate?.user_id && await trx('users').where({id:affiliate.user_id,active:true,is_admin:false}).first();
    if (!actor || !user) throw new PasswordResetError('An active connected affiliate account is required.');
    await trx('password_resets').where({user_id:user.id}).whereNull('used_at').update({used_at:now});
    await trx('password_resets').insert({user_id:user.id,token_hash:fingerprint(`password-reset:${raw}`),created_at:now,expires_at:now+3600000});
    await trx('audit_events').insert({actor_id:actorId,event:'password_reset_created',object_id:String(user.id),detail:'Private single-use link generated; no message sent.',created_at:now});
  });
  return raw;
}

async function resetFor(raw: string) {
  if (!/^[a-f0-9]{64}$/.test(raw)) return undefined;
  const reset = await db('password_resets').where({token_hash:fingerprint(`password-reset:${raw}`)}).whereNull('used_at').where('expires_at','>',Date.now()).first();
  if (!reset) return undefined;
  const user = await db('users').where({id:reset.user_id,active:true,is_admin:false}).first();
  const affiliate = await db('affiliates').where({user_id:reset.user_id,active:true}).first();
  return user && affiliate ? reset : undefined;
}

export const passwordResetRouter = Router();
passwordResetRouter.get('/reset-password/:token', async (req,res) => {
  const reset = await resetFor(String(req.params.token));
  res.status(reset?200:410).render('reset-password',{invalid:!reset,complete:false,error:null});
});
passwordResetRouter.post('/reset-password/:token', async (req,res) => {
  if (await rateLimit(`password-reset:${req.ip || req.socket.remoteAddress || 'unknown'}`,15,900000)) {
    res.status(429).render('reset-password',{invalid:false,complete:false,error:'Too many attempts. Try again in 15 minutes.'}); return;
  }
  const reset = await resetFor(String(req.params.token));
  if (!reset) { res.status(410).render('reset-password',{invalid:true,complete:false,error:null}); return; }
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (password.length<12 || password.length>256 || password!==req.body.passwordConfirm) {
    res.status(400).render('reset-password',{invalid:false,complete:false,error:'Use matching passwords between 12 and 256 characters.'}); return;
  }
  const hash = await hashPassword(password);
  try {
    await db.transaction(async trx => {
      const current = await trx('password_resets').where({id:reset.id}).first();
      const user = await trx('users').where({id:reset.user_id,active:true,is_admin:false}).first();
      const affiliate = await trx('affiliates').where({user_id:reset.user_id,active:true}).first();
      if (!current || current.used_at || current.expires_at<=Date.now() || !user || !affiliate) throw new PasswordResetError('This reset link is no longer available.');
      await trx('users').where({id:user.id}).update({password_hash:hash});
      await trx('password_resets').where({user_id:user.id}).whereNull('used_at').update({used_at:Date.now()});
      await trx('sessions').where({user_id:user.id}).delete();
      await trx('audit_events').insert({actor_id:user.id,event:'password_reset_completed',object_id:String(user.id),detail:'Existing sessions revoked; MFA settings preserved.',created_at:Date.now()});
    });
  } catch(error) {
    if (!(error instanceof PasswordResetError)) throw error;
    res.status(410).render('reset-password',{invalid:true,complete:false,error:null}); return;
  }
  await rotateSession(req,res);
  res.render('reset-password',{invalid:false,complete:true,error:null});
});
