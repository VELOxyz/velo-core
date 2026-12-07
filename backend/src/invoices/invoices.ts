import { BadRequestException, Body, Controller, ForbiddenException, Get, GoneException, HttpCode, Injectable, Logger, NotFoundException, Param, ParseUUIDPipe, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { AuthGuard, CurrentMerchant, Merchant } from '../auth/auth';
import { config } from '../config';
import { Db } from '../db';
import { InvoiceEvents } from '../events';
import { calculateFee } from '../lib/money';
import { parse } from '../lib/validate';
import { buildPaymentXdr, isAccount, passphrase, paymentInstructions } from '../stellar';

const Create = z.object({
  amount_usdc: z.string().regex(/^\d{1,7}(\.\d{1,7})?$/, 'decimal string, max 7 places').refine((a) => Number(a) > 0 && Number(a) <= 1_000_000, 'must be > 0 and <= 1,000,000'),
  description: z.string().max(500).default(''),
  expires_in_minutes: z.number().int().min(5).max(10080).default(60),
});
const List = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().optional(),
  status: z.enum(['pending', 'paid', 'expired', 'cancelled']).optional(),
});

const INVOICE_COLS = `id, description, amount_usdc, fee_usdc, gross_usdc, net_usdc, ref::text AS ref, status, expires_at, paid_at, tx_hash, created_at`;

@Controller('invoices')
@UseGuards(AuthGuard)
export class InvoicesController {
  constructor(private db: Db) {}

  @Post()
  async create(@CurrentMerchant() m: Merchant, @Body() body: unknown) {
    const b = parse(Create, body);
    const rates = await this.db.one('SELECT fee_bps, fee_fixed_usdc::text AS fixed FROM merchants WHERE id = $1', [m.id]);
    const f = calculateFee(b.amount_usdc, rates.fee_bps, rates.fixed);
    const inv = await this.db.one(
      `INSERT INTO invoices (merchant_id, description, amount_usdc, fee_usdc, gross_usdc, net_usdc, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(mins => $7)) RETURNING ${INVOICE_COLS}`,
      [m.id, b.description, f.amount, f.fee, f.gross, f.net, b.expires_in_minutes]);
    return { ...inv, payment_url: `${config().PAY_URL}/pay/${inv.id}` };
  }

  @Get()
  async list(@CurrentMerchant() m: Merchant, @Query() q: unknown) {
    const b = parse(List, q);
    let after: [string, string] | null = null;
    if (b.cursor) {
      const parts = Buffer.from(b.cursor, 'base64url').toString().split('|');
      if (parts.length !== 2 || !/^[0-9a-f-]{36}$/.test(parts[1])) throw new BadRequestException('bad cursor');
      after = parts as [string, string];
    }
    const rows = await this.db.query(
      `SELECT ${INVOICE_COLS}, created_at::text AS _ts FROM invoices
       WHERE merchant_id = $1 AND ($2::text IS NULL OR status = $2)
         AND ($3::timestamptz IS NULL OR (created_at, id) < ($3::timestamptz, $4::uuid))
       ORDER BY created_at DESC, id DESC LIMIT $5`,
      [m.id, b.status ?? null, after?.[0] ?? null, after?.[1] ?? null, b.limit]);
    const last = rows[rows.length - 1];
    return {
      data: rows.map(({ _ts, ...r }) => r),
      next_cursor: rows.length === b.limit ? Buffer.from(`${last._ts}|${last.id}`).toString('base64url') : null,
    };
  }

  @Get(':id')
  async get(@CurrentMerchant() m: Merchant, @Param('id', ParseUUIDPipe) id: string) {
    const inv = await this.db.one(`SELECT ${INVOICE_COLS} FROM invoices WHERE id = $1 AND merchant_id = $2`, [id, m.id]);
    if (!inv) throw new NotFoundException();
    const payments = await this.db.query('SELECT payer_address, amount_usdc, stellar_tx_hash, outcome, created_at FROM payment_events WHERE invoice_id = $1 ORDER BY id', [id]);
    return { ...inv, payments, payment_url: `${config().PAY_URL}/pay/${inv.id}` };
  }

  @Post(':id/cancel') @HttpCode(200)
  async cancel(@CurrentMerchant() m: Merchant, @Param('id', ParseUUIDPipe) id: string) {
    const inv = await this.db.one(`UPDATE invoices SET status = 'cancelled' WHERE id = $1 AND merchant_id = $2 AND status = 'pending' RETURNING ${INVOICE_COLS}`, [id, m.id]);
    if (!inv) throw new BadRequestException('only pending invoices can be cancelled');
    return inv;
  }
}

/** Unauthenticated: what the hosted checkout needs. No merchant PII beyond display name. */
@Controller('public/invoices')
export class CheckoutController {
  private log = new Logger('Checkout');
  constructor(private db: Db, private events: InvoiceEvents) {}

  private async load(id: string) {
    const inv = await this.db.one(
      `SELECT i.id, i.description, i.amount_usdc, i.fee_usdc, i.gross_usdc, i.ref::text AS ref, i.status, i.expires_at, i.paid_at, i.tx_hash, m.name AS merchant_name
       FROM invoices i JOIN merchants m ON m.id = i.merchant_id WHERE i.id = $1`, [id]);
    if (!inv) throw new NotFoundException();
    return inv;
  }

  @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string) {
    const { ref, ...inv } = await this.load(id);
    return { ...inv, network: config().STELLAR_NETWORK, network_passphrase: passphrase(), pay: paymentInstructions({ ref, gross_usdc: inv.gross_usdc }) };
  }

  /** Unsigned XDR for browser wallets (Freighter). The payer signs locally; we never see a key. */
  @Get(':id/prepare-tx') @Throttle({ default: { ttl: 60_000, limit: 10 } })
  async prepare(@Param('id', ParseUUIDPipe) id: string, @Query('payer') payer: string) {
    if (!payer || !isAccount(payer)) throw new BadRequestException('payer must be a G... Stellar public key');
    // shortcut: static env blocklist stands in for TRM/Chainalysis screening; wire a real provider before mainnet.
    if (config().BLOCKED_ADDRESSES.split(',').map((s) => s.trim()).includes(payer)) throw new ForbiddenException('payer address blocked by compliance screening');
    const inv = await this.load(id);
    if (inv.status !== 'pending') throw new GoneException(`invoice is ${inv.status}`);
    if (new Date(inv.expires_at) < new Date()) throw new GoneException('invoice is expired');
    try {
      return await buildPaymentXdr(payer, inv);
    } catch (e: any) {
      if (e?.response?.status === 404) throw new BadRequestException('payer account does not exist on this network');
      this.log.error(`prepare-tx failed: ${e?.message}`);
      throw e;
    }
  }

  /** SSE: pushes status changes. NOTIFY gives low latency; the 15s heartbeat re-reads the DB so a missed NOTIFY can't strand a payer. */
  @Get(':id/events')
  async stream(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request, @Res() res: Response) {
    const inv = await this.load(id);
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    let last = '';
    const send = (s: { status: string; tx_hash?: string | null }) => {
      const data = JSON.stringify({ status: s.status, tx_hash: s.tx_hash ?? null });
      if (data !== last) res.write(`data: ${data}\n\n`);
      last = data;
    };
    send(inv);
    const onEvent = (p: { status: string; tx_hash?: string }) => send(p);
    this.events.on(id, onEvent);
    const beat = setInterval(async () => {
      res.write(': ping\n\n');
      const cur = await this.db.one('SELECT status, tx_hash FROM invoices WHERE id = $1', [id]).catch(() => undefined);
      if (cur) send(cur);
    }, 15_000);
    req.on('close', () => { clearInterval(beat); this.events.off(id, onEvent); });
  }
}

@Injectable()
export class ExpiryJob {
  constructor(private db: Db) {}
  @Cron('*/1 * * * *')
  async expire() {
    await this.db.query(
      `WITH e AS (UPDATE invoices SET status = 'expired' WHERE status = 'pending' AND expires_at < now() RETURNING id)
       SELECT pg_notify('invoice_events', json_build_object('invoice_id', id, 'status', 'expired')::text) FROM e`);
  }
}
