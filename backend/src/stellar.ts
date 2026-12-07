import { Asset, BASE_FEE, Horizon, Memo, Networks, Operation, StrKey, TransactionBuilder } from '@stellar/stellar-sdk';
import { config } from './config';

export const passphrase = () => (config().STELLAR_NETWORK === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET);
export const usdc = () => new Asset(config().USDC_ASSET_CODE, config().USDC_ASSET_ISSUER);
export const horizon = () => new Horizon.Server(config().HORIZON_URL);
export const isAccount = (a: string) => StrKey.isValidEd25519PublicKey(a);

/** Payment instructions: pay the treasury, identify the invoice by MEMO_ID = invoice.ref.
 * MEMO_ID (not muxed M-addresses) because every major wallet supports memos; the reconciler accepts both. */
export function paymentInstructions(inv: { ref: string; gross_usdc: string }) {
  const c = config();
  const amount = inv.gross_usdc.replace(/\.?0+$/, '');
  const q = new URLSearchParams({ destination: c.TREASURY_PUBLIC_KEY, amount, asset_code: c.USDC_ASSET_CODE, asset_issuer: c.USDC_ASSET_ISSUER, memo: inv.ref, memo_type: 'MEMO_ID' });
  if (c.STELLAR_NETWORK === 'testnet') q.set('network_passphrase', Networks.TESTNET);
  return { destination: c.TREASURY_PUBLIC_KEY, amount, asset_code: c.USDC_ASSET_CODE, asset_issuer: c.USDC_ASSET_ISSUER, memo: inv.ref, memo_type: 'MEMO_ID', sep7: `web+stellar:pay?${q}` };
}

export async function buildPaymentXdr(payer: string, inv: { ref: string; gross_usdc: string }) {
  const account = await horizon().loadAccount(payer);
  const tx = new TransactionBuilder(account, { fee: String(Number(BASE_FEE) * 10), networkPassphrase: passphrase() })
    .addOperation(Operation.payment({ destination: config().TREASURY_PUBLIC_KEY, asset: usdc(), amount: inv.gross_usdc }))
    .addMemo(Memo.id(inv.ref))
    .setTimeout(300)
    .build();
  return { xdr: tx.toXDR(), network_passphrase: passphrase() };
}
