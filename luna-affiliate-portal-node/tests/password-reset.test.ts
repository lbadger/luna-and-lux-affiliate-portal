import {after,before,beforeEach,test} from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import {randomBytes} from 'node:crypto';
import {app} from '../src/app.js';
import {db,migrate} from '../src/db.js';
import {fingerprint} from '../src/crypto.js';
import {hashPassword,verifyPassword} from '../src/auth.js';
import {createPasswordReset} from '../src/password-reset.js';

const ownerPassword='Owner-test-password-123!', oldPassword='Affiliate-old-password-123!', newPassword='Affiliate-new-password-456!';
let owner:number,user:number,affiliate:number,ownerCookie:string,csrf:string,oldCookie:string,ownerHash:string,userHash:string;
before(async()=>{await migrate();ownerHash=await hashPassword(ownerPassword);userHash=await hashPassword(oldPassword);});
after(async()=>{await db.destroy();});
async function session(userId:number,mfa=true) {
  const raw=randomBytes(32).toString('hex'),token=randomBytes(32).toString('hex');
  await db('sessions').insert({token_hash:fingerprint(raw),user_id:userId,csrf_token:token,data:JSON.stringify({mfa_verified:mfa}),expires_at:Date.now()+3600000});
  return {cookie:`ll_portal=${raw}`,csrf:token};
}
beforeEach(async()=>{
  for(const table of ['audit_events','password_resets','affiliate_codes','affiliates','user_security','sessions','users','rate_limits']) await db(table).delete();
  [owner]=await db('users').insert({email:'owner@example.test',is_admin:true,active:true,password_hash:ownerHash});
  [user]=await db('users').insert({email:'affiliate@example.test',is_admin:false,active:true,password_hash:userHash});
  [affiliate]=await db('affiliates').insert({user_id:user,display_name:'Affiliate',email:'affiliate@example.test',active:true});
  await db('user_security').insert([{user_id:owner,totp_confirmed:true},{user_id:user,totp_confirmed:true}]);
  const admin=await session(owner);ownerCookie=admin.cookie;csrf=admin.csrf;
  oldCookie=(await session(user)).cookie;
});
function generate(values:Record<string,string>={},cookie=ownerCookie) {
  return request(app).post(`/manage/affiliates/${affiliate}`).set('Cookie',cookie).type('form').send({_csrf:csrf,action:'reset-password',current_password:ownerPassword,...values});
}
const csrfFrom=(html:string)=>html.match(/name="_csrf" value="([a-f0-9]{64})"/)![1];

test('admin-generated reset is single use, revokes sessions and preserves MFA',async()=>{
  await generate({current_password:'wrong-password'}).expect(400);
  await generate({_csrf:''}).expect(403);
  assert.equal((await db('password_resets')).length,0);
  const result=await generate().expect(200);
  const raw=result.text.match(/\/reset-password\/([a-f0-9]{64})/)![1];
  assert.notEqual((await db('password_resets').first()).token_hash,raw);
  const agent=request.agent(app),path=`/reset-password/${raw}`;
  const page=await agent.get(path).expect(200),token=csrfFrom(page.text);
  await agent.post(path).type('form').send({password:newPassword,passwordConfirm:newPassword}).expect(403);
  await agent.post(path).type('form').send({_csrf:token,password:newPassword,passwordConfirm:'mismatch'}).expect(400);
  await agent.post(path).type('form').send({_csrf:token,password:newPassword,passwordConfirm:newPassword}).expect(200);
  const changed=await db('users').where({id:user}).first();
  assert.equal(await verifyPassword(newPassword,changed.password_hash),true);
  assert.equal(await verifyPassword(oldPassword,changed.password_hash),false);
  assert.equal(changed.is_admin,false);
  assert.equal((await db('sessions').where({user_id:user})).length,0);
  assert.equal((await db('user_security').where({user_id:user}).first()).totp_confirmed,true);
  await request(app).get('/').set('Cookie',oldCookie).expect(302);
  await agent.get(path).expect(410);
  const login=await agent.get('/login').expect(200);
  await agent.post('/login').type('form').send({_csrf:csrfFrom(login.text),email:'affiliate@example.test',password:newPassword}).expect(302).expect('Location','/login/mfa');
});

test('reset generation requires an MFA-verified admin and active affiliate; new links invalidate old ones',async()=>{
  await generate({},oldCookie).expect(403);
  const noMfa=await session(owner,false);
  await generate({_csrf:noMfa.csrf},noMfa.cookie).expect(302).expect('Location','/login/mfa');
  const first=await createPasswordReset(affiliate,owner),second=await createPasswordReset(affiliate,owner);
  await request(app).get(`/reset-password/${first}`).expect(410);
  await request(app).get(`/reset-password/${second}`).expect(200);
  await db('password_resets').whereNull('used_at').update({expires_at:Date.now()-1});
  await request(app).get(`/reset-password/${second}`).expect(410);
  await db('affiliates').where({id:affiliate}).update({active:false});
  await generate().expect(400);
  await assert.rejects(()=>createPasswordReset(affiliate,user));
});

test('concurrent reset submissions consume the link exactly once',async()=>{
  const raw=await createPasswordReset(affiliate,owner),path=`/reset-password/${raw}`;
  const agents=[request.agent(app),request.agent(app)];
  const tokens=await Promise.all(agents.map(async agent=>csrfFrom((await agent.get(path).expect(200)).text)));
  const responses=await Promise.all(agents.map((agent,index)=>agent.post(path).type('form').send({_csrf:tokens[index],password:newPassword,passwordConfirm:newPassword})));
  assert.deepEqual(responses.map(response=>response.status).sort(),[200,410]);
  assert.equal((await db('audit_events').where({event:'password_reset_completed'})).length,1);
});
