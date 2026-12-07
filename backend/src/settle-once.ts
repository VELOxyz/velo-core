import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { SettlementService } from './settlement/settlement';

// Ops entry point: run one settlement pass now (same code path as the 02:00 cron).
async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['log', 'warn', 'error'] });
  console.log(JSON.stringify(await app.get(SettlementService).settleAll(), null, 2));
  await app.close();
}
main().catch((e) => { console.error(e); process.exit(1); });
