import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Injectable, Logger, NotFoundException, Param, ParseIntPipe, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { z } from 'zod';
import { AuthGuard, CurrentMerchant, Merchant } from '../auth/auth';
import { config } from '../config';
import { Db } from '../db';
import { decrypt, encrypt, randomToken, signWebhook } from '../lib/crypto';
import { assertPublicUrl } from '../lib/ssrf';
import { parse } from '../lib/validate';

const Create = z.object({
  url: z.string().url().max(2000),
  events: z.array(z.enum(['invoice.paid'])).min(1).default(['invoice.paid']),
});

@Controller('webhooks')
@UseGuards(AuthGuard)
export class WebhooksController {
  constructor(private db: Db) {}

  @Post()
  async create(@CurrentMerchant() m: Merchant, @Body() body: unknown) {
    const b = parse(Create, body);
    if (!config().WEBHOOK_ALLOW_PRIVATE) await assertPublicUrl(b.url).catch((e) => { throw new BadRequestException(e.message); });
    const secret = randomToken('whsec_');
    const row = await this.db.one('INSERT INTO webhooks (merchant_id, url, secret_enc, events) VALUES ($1, $2, $3, $4) RETURNING id, url, events, active, created_at',
      [m.id, b.url, encrypt(secret, config().DATA_ENC_KEY), b.events]);
    return { ...row, secret }; // shown once
  }

  @Get()
  list(@CurrentMerchant() m: Merchant) {
    return this.db.query('SELECT id, url, events, active, created_at FROM webhooks WHERE merchant_id = $1 AND active ORDER BY created_at DESC', [m.id]);
  }

  @Delete(':id') @HttpCode(204)
  async remove(@CurrentMerchant() m: Merchant, @Param('id', ParseUUIDPipe) id: string) {
    const r = await this.db.one('UPDATE webhooks SET active = false WHERE id = $1 AND merchant_id = $2 RETURNING id', [id, m.id]);
    if (!r) throw new NotFoundException();
  }

  @Get(':id/deliveries')
  deliveries(@CurrentMerchant() m: Merchant, @Param('id', ParseUUIDPipe) id: string) {
    return this.db.query(
      `SELECT d.id, d.event_type, d.status, d.attempts, d.response_status, d.last_error, d.next_retry_at, d.created_at
       FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id WHERE w.id = $1 AND w.merchant_id = $2 ORDER BY d.id DESC LIMIT 100`, [id, m.id]);
  }

  @Post('deliveries/:id/retry') @HttpCode(200)
  async retry(@CurrentMerchant() m: Merchant, @Param('id', ParseIntPipe) id: number) {
    const r = await this.db.one(
      `UPDATE webhook_deliveries d SET status = 'pending', next_retry_at = now(), attempts = 0 FROM webhooks w
       WHERE d.id = $1 AND w.id = d.webhook_id AND w.merchant_id = $2 RETURNING d.id`, [id, m.id]);
    if (!r) throw new NotFoundException();
    return r;
  }
}

export const BACKOFF_MIN = [1, 5, 30, 120, 720]; // after attempt n, wait BACKOFF_MIN[n-1] minutes; dead after the last

/** Outbox worker: the reconciler writes delivery rows in the same transaction as the payment, so nothing is lost on a crash.
 * Rows are leased with FOR UPDATE SKIP LOCKED, so several API instances can run this safely. */
@Injectable()
export class WebhookWorker {
  private log = new Logger('WebhookWorker');
  private running = false;
  constructor(private db: Db) {}

  @Interval(3000)
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const due = await this.db.query(
        `UPDATE webhook_deliveries d SET next_retry_at = now() + interval '2 minutes'
         FROM (SELECT id FROM webhook_deliveries WHERE status = 'pending' AND next_retry_at <= now() ORDER BY id LIMIT 20 FOR UPDATE SKIP LOCKED) due, webhooks w
         WHERE d.id = due.id AND w.id = d.webhook_id
         RETURNING d.id, d.event_type, d.payload, d.attempts, w.url, w.secret_enc, w.active`);
      await Promise.all(due.map((d) => this.deliver(d)));
    } catch (e) {
      this.log.error(`tick failed: ${(e as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  async deliver(d: { id: number; event_type: string; payload: unknown; attempts: number; url: string; secret_enc: string; active: boolean }) {
    let status: number | null = null;
    let error: string | null = null;
    if (!d.active) error = 'endpoint disabled';
    else {
      try {
        if (!config().WEBHOOK_ALLOW_PRIVATE) await assertPublicUrl(d.url);
        const body = JSON.stringify(d.payload);
        const res = await fetch(d.url, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
          headers: { 'content-type': 'application/json', 'user-agent': 'Velo-Webhooks/1', 'x-velo-event': d.event_type, 'x-velo-delivery': String(d.id), 'x-velo-signature': signWebhook(body, decrypt(d.secret_enc, config().DATA_ENC_KEY)) },
          body,
        });
        status = res.status;
        if (!res.ok) error = `HTTP ${res.status}`;
      } catch (e) {
        error = (e as Error).message.slice(0, 500);
      }
    }
    const attempts = d.attempts + 1;
    const dead = error !== null && (attempts > BACKOFF_MIN.length || !d.active);
    await this.db.query(
      `UPDATE webhook_deliveries SET attempts = $2, response_status = $3, last_error = $4,
         status = $5, next_retry_at = now() + make_interval(mins => $6) WHERE id = $1`,
      [d.id, attempts, status, error, error === null ? 'delivered' : dead ? 'dead' : 'pending', BACKOFF_MIN[attempts - 1] ?? 0]);
    if (error) this.log.warn(`delivery ${d.id} attempt ${attempts} failed: ${error}${dead ? ' (dead)' : ''}`);
    else this.log.log(`delivery ${d.id} delivered (${status})`);
  }
}
