import { Controller, Get, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AuthController, AuthGuard } from './auth/auth';
import { Db } from './db';
import { InvoiceEvents } from './events';
import { CheckoutController, ExpiryJob, InvoicesController } from './invoices/invoices';
import { SettlementsController, SettlementService } from './settlement/settlement';
import { WebhooksController, WebhookWorker } from './webhooks/webhooks';

@Controller('health')
class HealthController {
  constructor(private db: Db) {}
  @Get()
  async health() {
    const t = Date.now();
    await this.db.query('SELECT 1');
    const [r] = await this.db.query(`SELECT value, now() - updated_at AS lag FROM reconciler_state WHERE key = 'cursor'`);
    return { status: 'ok', db_ms: Date.now() - t, reconciler_cursor_age: r?.lag ?? null };
  }
}

@Module({
  imports: [ScheduleModule.forRoot(), ThrottlerModule.forRoot([{ ttl: 60_000, limit: 120 }])],
  controllers: [HealthController, AuthController, InvoicesController, CheckoutController, WebhooksController, SettlementsController],
  providers: [Db, InvoiceEvents, AuthGuard, ExpiryJob, WebhookWorker, SettlementService, { provide: APP_GUARD, useClass: ThrottlerGuard }],
})
export class AppModule {}
