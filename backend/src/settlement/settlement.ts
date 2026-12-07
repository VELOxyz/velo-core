import { Controller, Get, Injectable, Logger, UseGuards } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Keypair, Memo, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { AuthGuard, CurrentMerchant, Merchant } from '../auth/auth';
import { config } from '../config';
import { Db } from '../db';
import { horizon, passphrase, usdc } from '../stellar';

@Controller('settlements')
@UseGuards(AuthGuard)
export class SettlementsController {
  constructor(private db: Db) {}

  @Get()
  async list(@CurrentMerchant() m: Merchant) {
    const [balance] = await this.db.query(`SELECT COALESCE(SUM(net_usdc), 0)::text AS unsettled_usdc FROM ledger_entries WHERE merchant_id = $1 AND settlement_id IS NULL`, [m.id]);
    const data = await this.db.query('SELECT id, amount_usdc, destination, status, tx_hash, error, created_at, settled_at FROM settlements WHERE merchant_id = $1 ORDER BY created_at DESC LIMIT 100', [m.id]);
    return { ...balance, data };
  }
}

/** Pays each merchant's unsettled net balance from the treasury.
 * Money safety: ledger rows are attached to the settlement BEFORE submitting, so a balance can never be paid twice.
 * A definite Horizon rejection releases them for the next run; an ambiguous failure (timeout/5xx) leaves the settlement
 * in 'submitting' for a human to reconcile against the chain — never auto-retried. */
@Injectable()
export class SettlementService {
  private log = new Logger('Settlement');
  constructor(private db: Db) {}

  @Cron('0 2 * * *')
  async runDaily() {
    if (!config().TREASURY_SECRET) return this.log.warn('TREASURY_SECRET not set; skipping settlement run');
    await this.settleAll();
  }

  async settleAll() {
    const merchants = await this.db.query<{ id: string; stellar_address: string }>(
      `SELECT m.id, m.stellar_address FROM merchants m JOIN ledger_entries l ON l.merchant_id = m.id
       WHERE l.settlement_id IS NULL AND m.stellar_address IS NOT NULL AND m.status = 'active'
       GROUP BY m.id HAVING SUM(l.net_usdc) >= $1`, [config().SETTLEMENT_MIN_USDC]);
    const results = [];
    for (const m of merchants) results.push(await this.settleMerchant(m.id, m.stellar_address));
    return results;
  }

  async settleMerchant(merchantId: string, destination: string) {
    const s = await this.db.tx(async (c) => {
      const locked = await c.query('SELECT id FROM ledger_entries WHERE merchant_id = $1 AND settlement_id IS NULL FOR UPDATE', [merchantId]);
      if (!locked.rowCount) return undefined;
      const ids = locked.rows.map((r) => r.id);
      const { rows: [st] } = await c.query(
        `INSERT INTO settlements (merchant_id, amount_usdc, destination) SELECT $1, SUM(net_usdc), $2 FROM ledger_entries WHERE id = ANY($3) RETURNING id, amount_usdc::text AS amount`,
        [merchantId, destination, ids]);
      await c.query('UPDATE ledger_entries SET settlement_id = $1 WHERE id = ANY($2)', [st.id, ids]);
      return st as { id: string; amount: string };
    });
    if (!s) return undefined;

    let txHash: string | undefined;
    try {
      const kp = Keypair.fromSecret(config().TREASURY_SECRET!);
      const account = await horizon().loadAccount(kp.publicKey());
      const tx = new TransactionBuilder(account, { fee: '1000', networkPassphrase: passphrase() })
        .addOperation(Operation.payment({ destination, asset: usdc(), amount: s.amount }))
        .addMemo(Memo.hash(Buffer.from(s.id.replace(/-/g, '').padEnd(64, '0'), 'hex')))
        .setTimeout(120)
        .build();
      tx.sign(kp);
      txHash = Buffer.from(tx.hash()).toString('hex');
      await this.db.query('UPDATE settlements SET tx_hash = $2 WHERE id = $1', [s.id, txHash]);
      await horizon().submitTransaction(tx);
      await this.db.query(`UPDATE settlements SET status = 'completed', settled_at = now() WHERE id = $1`, [s.id]);
      this.log.log(`settlement ${s.id}: ${s.amount} USDC -> ${destination} tx ${txHash}`);
      return { id: s.id, status: 'completed', tx_hash: txHash };
    } catch (e: any) {
      const status = e?.response?.status;
      const codes = e?.response?.data?.extras?.result_codes;
      const msg = codes ? JSON.stringify(codes) : String(e?.message ?? e);
      if (status === 400 || !txHash) {
        // Definitely not applied on-chain: release the balance for the next run.
        await this.db.tx(async (c) => {
          await c.query(`UPDATE settlements SET status = 'failed', error = $2 WHERE id = $1`, [s.id, msg]);
          await c.query('UPDATE ledger_entries SET settlement_id = NULL WHERE settlement_id = $1', [s.id]);
        });
        this.log.error(`settlement ${s.id} failed: ${msg}`);
        return { id: s.id, status: 'failed', error: msg };
      }
      await this.db.query('UPDATE settlements SET error = $2 WHERE id = $1', [s.id, `AMBIGUOUS, check tx ${txHash} on-chain: ${msg}`]);
      this.log.error(`settlement ${s.id} AMBIGUOUS (tx ${txHash}); needs manual reconciliation: ${msg}`);
      return { id: s.id, status: 'submitting', tx_hash: txHash, error: msg };
    }
  }
}
