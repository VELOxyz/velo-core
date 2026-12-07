import { Body, CanActivate, ConflictException, Controller, createParamDecorator, Delete, ExecutionContext, Get, HttpCode, Injectable, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { StrKey } from '@stellar/stellar-sdk';
import bcrypt from 'bcryptjs';
import type { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from '../config';
import { Db } from '../db';
import { randomToken, sha256 } from '../lib/crypto';
import { parse } from '../lib/validate';

export const COOKIE = 'velo_session';
export type Merchant = { id: string; email: string; name: string; tier: string; stellar_address: string | null };
const MERCHANT_COLS = 'id, email, name, tier, stellar_address';

/** Accepts the httpOnly session cookie (dashboard) or `Authorization: Bearer sk_...` (server-to-server). */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private db: Db) {}
  async canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest<Request & { merchant?: Merchant }>();
    const bearer = req.headers.authorization?.match(/^Bearer (sk_(?:live|test)_\S+)$/)?.[1];
    let m: Merchant | undefined;
    if (bearer) {
      m = await this.db.one(
        `WITH k AS (UPDATE api_keys SET last_used_at = now() WHERE key_hash = $1 AND revoked_at IS NULL RETURNING merchant_id)
         SELECT ${MERCHANT_COLS} FROM merchants WHERE id = (SELECT merchant_id FROM k) AND status = 'active'`, [sha256(bearer)]);
    } else if (req.cookies?.[COOKIE]) {
      try {
        const { sub } = jwt.verify(req.cookies[COOKIE], config().JWT_SECRET, { algorithms: ['HS256'] }) as { sub: string };
        m = await this.db.one(`SELECT ${MERCHANT_COLS} FROM merchants WHERE id = $1 AND status = 'active'`, [sub]);
      } catch { /* invalid/expired token -> 401 below */ }
    }
    if (!m) throw new UnauthorizedException();
    req.merchant = m;
    return true;
  }
}

export const CurrentMerchant = createParamDecorator((_: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest().merchant as Merchant);

const Credentials = z.object({ email: z.string().email().max(254).toLowerCase(), password: z.string().min(12).max(200) });
const Register = Credentials.extend({ name: z.string().trim().min(1).max(120) });
const UpdateMe = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  stellar_address: z.string().refine((a) => StrKey.isValidEd25519PublicKey(a), 'must be a G... Stellar public key').nullable().optional(),
});
const NewKey = z.object({ name: z.string().trim().min(1).max(80) });

function setSession(res: Response, merchantId: string) {
  const c = config();
  // shortcut: single 8h token, no refresh rotation; add refresh tokens if sessions need to outlive a workday.
  const token = jwt.sign({ sub: merchantId }, c.JWT_SECRET, { algorithm: 'HS256', expiresIn: '8h' });
  res.cookie(COOKIE, token, { httpOnly: true, secure: c.NODE_ENV === 'production', sameSite: 'strict', maxAge: 8 * 3600_000, path: '/', domain: c.COOKIE_DOMAIN });
}

@Controller()
export class AuthController {
  constructor(private db: Db) {}

  @Post('auth/register') @Throttle({ default: { ttl: 3600_000, limit: 10 } })
  async register(@Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const b = parse(Register, body);
    const hash = await bcrypt.hash(b.password, 12);
    const m = await this.db.one<Merchant>(
      `INSERT INTO merchants (email, password_hash, name) VALUES ($1, $2, $3) ON CONFLICT (email) DO NOTHING RETURNING ${MERCHANT_COLS}`, [b.email, hash, b.name]);
    if (!m) throw new ConflictException('email already registered');
    setSession(res, m.id);
    return m;
  }

  @Post('auth/login') @HttpCode(200) @Throttle({ default: { ttl: 60_000, limit: 10 } })
  async login(@Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const b = parse(Credentials, body);
    const row = await this.db.one(`SELECT ${MERCHANT_COLS}, password_hash, status FROM merchants WHERE email = $1`, [b.email]);
    // Always run bcrypt so timing doesn't reveal which emails exist.
    const ok = await bcrypt.compare(b.password, row?.password_hash ?? '$2b$12$invalidinvalidinvalidinvalidinvalidinvalidinvalidinva');
    if (!row || !ok || row.status !== 'active') throw new UnauthorizedException('invalid email or password');
    setSession(res, row.id);
    const { password_hash, status, ...m } = row;
    return m;
  }

  @Post('auth/logout') @HttpCode(204)
  logout(@Res({ passthrough: true }) res: Response) {
    res.clearCookie(COOKIE, { path: '/', domain: config().COOKIE_DOMAIN });
  }

  @Get('me') @UseGuards(AuthGuard)
  me(@CurrentMerchant() m: Merchant) {
    return m;
  }

  @Patch('me') @UseGuards(AuthGuard)
  async updateMe(@CurrentMerchant() m: Merchant, @Body() body: unknown) {
    const b = parse(UpdateMe, body);
    return this.db.one(
      `UPDATE merchants SET name = COALESCE($2, name), stellar_address = CASE WHEN $3 THEN $4 ELSE stellar_address END WHERE id = $1 RETURNING ${MERCHANT_COLS}`,
      [m.id, b.name ?? null, b.stellar_address !== undefined, b.stellar_address ?? null]);
  }

  @Get('api-keys') @UseGuards(AuthGuard)
  listKeys(@CurrentMerchant() m: Merchant) {
    return this.db.query('SELECT id, prefix, name, last_used_at, created_at FROM api_keys WHERE merchant_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC', [m.id]);
  }

  @Post('api-keys') @UseGuards(AuthGuard)
  async createKey(@CurrentMerchant() m: Merchant, @Body() body: unknown) {
    const { name } = parse(NewKey, body);
    const key = randomToken(config().STELLAR_NETWORK === 'mainnet' ? 'sk_live_' : 'sk_test_');
    const row = await this.db.one('INSERT INTO api_keys (merchant_id, key_hash, prefix, name) VALUES ($1, $2, $3, $4) RETURNING id, prefix, name, created_at',
      [m.id, sha256(key), key.slice(0, 12), name]);
    return { ...row, key }; // plaintext returned exactly once
  }

  @Delete('api-keys/:id') @UseGuards(AuthGuard) @HttpCode(204)
  async revokeKey(@CurrentMerchant() m: Merchant, @Param('id', ParseUUIDPipe) id: string) {
    const r = await this.db.one('UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND merchant_id = $2 AND revoked_at IS NULL RETURNING id', [id, m.id]);
    if (!r) throw new NotFoundException();
  }
}

