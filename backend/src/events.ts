import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { EventEmitter } from 'events';
import { Client } from 'pg';
import { config } from './config';

/** Fans out Postgres NOTIFY invoice_events (sent by the reconciler inside its commit) to SSE listeners. */
@Injectable()
export class InvoiceEvents extends EventEmitter implements OnModuleInit, OnModuleDestroy {
  private log = new Logger('InvoiceEvents');
  private client?: Client;
  private stopped = false;

  onModuleInit() {
    this.setMaxListeners(0);
    void this.connect();
  }

  private async connect() {
    if (this.stopped) return;
    const c = new Client({ connectionString: config().DATABASE_URL });
    c.on('notification', (n) => {
      try {
        const p = JSON.parse(n.payload ?? '{}');
        if (p.invoice_id) this.emit(p.invoice_id, p);
      } catch { /* ignore malformed */ }
    });
    const retry = () => { c.removeAllListeners('error'); c.removeAllListeners('end'); setTimeout(() => void this.connect(), 1000); };
    c.on('error', (e) => { this.log.warn(`listener error: ${e.message}`); retry(); });
    c.on('end', () => { if (!this.stopped) retry(); });
    try {
      await c.connect();
      await c.query('LISTEN invoice_events');
      this.client = c;
    } catch (e) {
      this.log.warn(`listener connect failed: ${(e as Error).message}`);
      setTimeout(() => void this.connect(), 1000);
    }
  }

  async onModuleDestroy() {
    this.stopped = true;
    await this.client?.end().catch(() => undefined);
  }
}
