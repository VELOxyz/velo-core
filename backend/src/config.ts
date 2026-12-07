import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(3001),
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32),
  DATA_ENC_KEY: z.string().refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64'),
  CORS_ORIGINS: z.string().default('http://localhost:3000'),
  COOKIE_DOMAIN: z.string().optional(),
  PAY_URL: z.string().default('http://localhost:3000'),
  STELLAR_NETWORK: z.enum(['testnet', 'mainnet']).default('testnet'),
  HORIZON_URL: z.string().default('https://horizon-testnet.stellar.org'),
  TREASURY_PUBLIC_KEY: z.string().min(56),
  // shortcut: treasury secret in env is fine for testnet only; mainnet needs a KMS / native multisig signer.
  TREASURY_SECRET: z.string().optional(),
  USDC_ASSET_CODE: z.string().default('USDC'),
  USDC_ASSET_ISSUER: z.string().min(56),
  BLOCKED_ADDRESSES: z.string().default(''),
  WEBHOOK_ALLOW_PRIVATE: z.coerce.boolean().default(false),
  SETTLEMENT_MIN_USDC: z.string().default('1'),
});

export type Config = z.infer<typeof schema>;
let cached: Config | undefined;
export function config(): Config {
  if (!cached) {
    const parsed = schema.safeParse(process.env);
    if (!parsed.success) {
      console.error('Invalid environment:', parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
      process.exit(1);
    }
    if (parsed.data.STELLAR_NETWORK === 'mainnet' && parsed.data.TREASURY_SECRET) {
      console.error('Refusing to start: TREASURY_SECRET in env is testnet-only.');
      process.exit(1);
    }
    cached = parsed.data;
  }
  return cached;
}
