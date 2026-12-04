export type Row = Record<string, any>;
export interface Reference { field: string; table: string; deletion?: 'cascade' | 'null' }
export interface Collection { key: string; defaults: Row; required: string[]; unique: string[][]; refs: Reference[] }
const ref = (field: string, table: string, deletion?: 'cascade' | 'null'): Reference => ({field, table, deletion});
const define = (defaults: Row, required: string[], unique: string[][] = [], refs: Reference[] = [], key = 'id'): Collection => ({key, defaults, required, unique, refs});
// Document defaults and integrity rules. All writes are validated before atomic commit.
export const collections: Record<string, Collection> = {
  users: define({email:null,password_hash:null,full_name:'',is_admin:false,active:true,created_at:0}, [], [['email']]),
  user_security: define({encrypted_totp_secret:'',totp_confirmed:false,last_totp_step:-1}, ['user_id'], [], [ref('user_id','users','cascade')], 'user_id'),
  sessions: define({user_id:null,data:'{}',expires_at:0,created_at:0}, ['token_hash','csrf_token'], [], [ref('user_id','users','cascade')], 'token_hash'),
  customer_identities: define({email:''}, ['user_id','issuer','subject','customer_id'], [['user_id'],['issuer','subject']], [ref('user_id','users','cascade')]),
  affiliates: define({user_id:null,email:'',active:true,commission_bps:1500,encrypted_profile:'',created_at:0}, ['display_name'], [['user_id']], [ref('user_id','users','null')]),
  affiliate_codes: define({}, ['affiliate_id','code'], [['code']], [ref('affiliate_id','affiliates')]),
  applications: define({user_id:null,preferred_code:'',encrypted_details:'',status:'pending',affiliate_id:null,reviewed_by:null,review_note:'',created_at:0,reviewed_at:null}, ['full_name','email'], [['user_id'],['email']], [ref('user_id','users','null'),ref('affiliate_id','affiliates'),ref('reviewed_by','users','null')]),
  password_resets: define({created_at:0,expires_at:0,used_at:null}, ['user_id','token_hash'], [['token_hash']], [ref('user_id','users','cascade')]),
  invitations: define({expires_at:0,used_at:null}, ['affiliate_id','token_hash'], [['token_hash']], [ref('affiliate_id','affiliates','cascade')]),
  // Legacy records are retained only for backup compatibility; no runtime tracking uses them.
  referral_clicks: define({campaign:'general',campaign_tracked:false,counted:true,created_at:0}, ['id','affiliate_id','code','visitor_hash'], [], [ref('affiliate_id','affiliates')]),
  orders: define({demo:false,name:'',affiliate_id:null,code:'',currency:'USD',created_at:0,updated_at:0,paid_at:null,eligible_cents:0,total_cents:0,target_commission_cents:0,commission_bps:1500,review_reason:'',cancelled:false,test:false,items:'[]',click_id:null,sync_at:0}, ['shopify_id','public_ref','financial_status'], [['shopify_id'],['public_ref']], [ref('affiliate_id','affiliates'),ref('click_id','referral_clicks','null')]),
  payouts: define({demo:false,currency:'USD',encrypted_destination:'',paid_at:0,entry_ids:[]}, ['affiliate_id','amount_cents','reference','recorded_by'], [['reference']], [ref('affiliate_id','affiliates'),ref('recorded_by','users')]),
  commission_entries: define({available_at:0,payout_id:null,created_at:0}, ['affiliate_id','order_id','amount_cents','reason'], [], [ref('affiliate_id','affiliates'),ref('order_id','orders'),ref('payout_id','payouts')]),
  audit_events: define({actor_id:null,object_id:'',detail:'',created_at:0}, ['event'], [], [ref('actor_id','users','null')]),
  webhook_events: define({shopify_order_id:'',status:'pending',attempts:0,error:'',created_at:0,updated_at:0}, ['event_id','topic'], [['event_id']]),
  sync_state: define({value:'',updated_at:0}, ['key'], [], [], 'key'),
  rate_limits: define({count:0,window_start:0,blocked_until:null}, ['key'], [], [], 'key'),
};
