import 'dotenv/config';

function integer(name: string, fallback: number, min: number, max: number) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}.`);
  return value;
}
const env = process.env;
const nodeEnv = env.NODE_ENV || 'development';
const production = nodeEnv === 'production';
const dynamodbEndpoint = (env.DYNAMODB_ENDPOINT || '').trim();
const dynamodbLocal = env.DYNAMODB_LOCAL === 'true';
if (dynamodbLocal && !dynamodbEndpoint) throw new Error('DYNAMODB_LOCAL requires an explicit DYNAMODB_ENDPOINT.');
if (!dynamodbLocal && dynamodbEndpoint) throw new Error('Custom endpoints require DYNAMODB_LOCAL=true; AWS uses its regional endpoint.');
if (nodeEnv === 'test' && (!dynamodbLocal || !/^http:\/\/(127\.0\.0\.1|localhost|dynamodb-test)(:\d+)?$/.test(dynamodbEndpoint))) throw new Error('Tests require an explicit local DynamoDB endpoint.');
const dynamodbTable = env.DYNAMODB_TABLE || 'luna-affiliates';
if (!/^[A-Za-z0-9_.-]{3,200}$/.test(dynamodbTable)) throw new Error('Invalid DYNAMODB_TABLE.');
const demoMode = env.DEMO_MODE === 'true';
if (production && demoMode) throw new Error('Demo mode is disabled in production.');
const publicUrl = (env.PUBLIC_URL || (production ? 'https://affiliates.lunaandlux.com' : 'http://localhost:3000')).replace(/\/$/, '');
const publicParsed = new URL(publicUrl);
if (publicParsed.username || publicParsed.password || publicParsed.search || publicParsed.hash || publicParsed.pathname !== '/' || !['http:', 'https:'].includes(publicParsed.protocol) || (production && publicParsed.protocol !== 'https:')) throw new Error('PUBLIC_URL must be an origin, using HTTPS in production.');
const storeUrl = (env.STOREFRONT_URL || 'https://lunaandlux.com').replace(/\/$/, '');
const storeParsed = new URL(storeUrl);
if (storeParsed.protocol !== 'https:' || storeParsed.username || storeParsed.password || storeParsed.hash || storeParsed.search) throw new Error('STOREFRONT_URL must be a trusted HTTPS URL.');
const sessionSecret = env.SESSION_SECRET || (production ? '' : 'development-only-session-secret-change-in-production');
const encryptionKey = env.DATA_ENCRYPTION_KEY || (production ? '' : Buffer.alloc(32, 7).toString('base64'));
if (sessionSecret.length < 32) throw new Error('Set SESSION_SECRET to at least 32 random characters.');
if (Buffer.from(encryptionKey, 'base64').length !== 32) throw new Error('DATA_ENCRYPTION_KEY must be 32 random bytes encoded as base64.');
const customerLoginEnabled = env.SHOPIFY_CUSTOMER_LOGIN_ENABLED === 'true';
const customerClientType = env.SHOPIFY_CUSTOMER_CLIENT_TYPE || 'confidential';
if (!['public', 'confidential'].includes(customerClientType)) throw new Error('Invalid SHOPIFY_CUSTOMER_CLIENT_TYPE.');
const customerRedirectUri = env.SHOPIFY_CUSTOMER_REDIRECT_URI || `${publicUrl}/login/shopify/callback`;
if (customerLoginEnabled && (!env.SHOPIFY_CUSTOMER_CLIENT_ID || (customerClientType === 'confidential' && !env.SHOPIFY_CUSTOMER_CLIENT_SECRET) || new URL(customerRedirectUri).origin !== publicParsed.origin || !customerRedirectUri.startsWith('https://'))) throw new Error('Configure the customer-account client and HTTPS callback on PUBLIC_URL before enabling Shopify login.');
const shopifyClientSecret = env.SHOPIFY_CLIENT_SECRET || '';
if (demoMode && (env.SHOPIFY_SHOP || env.SHOPIFY_ACCESS_TOKEN || shopifyClientSecret || customerLoginEnabled)) throw new Error('Demo mode must not use real Shopify credentials.');

export const config = {
  port: integer('PORT', 3000, 1, 65535), host: env.HOST || '0.0.0.0', nodeEnv, demoMode, production,
  publicUrl, storeUrl, sessionSecret, encryptionKey,
  dynamodb: {
    region: env.AWS_REGION || 'us-east-1', endpoint: dynamodbEndpoint, local: dynamodbLocal,
    table: nodeEnv === 'test' ? `luna-test-${process.pid}` : dynamodbTable,
  },
  commissionHoldDays: integer('COMMISSION_HOLD_DAYS', 30, 0, 365),
  shopifyShop: (env.SHOPIFY_SHOP || '').trim().toLowerCase(), shopifyApiVersion: env.SHOPIFY_API_VERSION || '2026-10',
  shopifyClientId: env.SHOPIFY_CLIENT_ID || '', shopifyClientSecret, shopifyAccessToken: env.SHOPIFY_ACCESS_TOKEN || '',
  shopifyWebhookSecret: env.SHOPIFY_WEBHOOK_SECRET || shopifyClientSecret,
  customerLoginEnabled, customerAccountDomain: env.SHOPIFY_CUSTOMER_ACCOUNT_DOMAIN || 'lunaandlux.com',
  customerClientId: env.SHOPIFY_CUSTOMER_CLIENT_ID || '', customerClientSecret: env.SHOPIFY_CUSTOMER_CLIENT_SECRET || '', customerClientType,
  customerRedirectUri, customerAllowedEndpointHosts: (env.SHOPIFY_CUSTOMER_ALLOWED_ENDPOINT_HOSTS || 'shopify.com,account.lunaandlux.com').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
  syncIntervalSeconds: integer('SYNC_INTERVAL_SECONDS', 300, 30, 86400), syncLookbackDays: integer('SYNC_LOOKBACK_DAYS', 60, 1, 3650),
  clickRetentionDays: integer('CLICK_RETENTION_DAYS', 365, 30, 3650), webhookRetentionDays: integer('WEBHOOK_RETENTION_DAYS', 90, 7, 3650),
  trustProxy: env.TRUST_PROXY === 'false' ? false : integer('TRUST_PROXY', 1, 0, 5),
};
