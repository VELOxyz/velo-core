// All money math in stroops (1e-7) as BigInt. Never floats.
const SCALE = 10_000_000n;

export function toStroops(s: string): bigint {
  const m = /^(\d{1,12})(?:\.(\d{1,7}))?$/.exec(s.trim());
  if (!m) throw new Error(`invalid amount: ${s}`);
  return BigInt(m[1]) * SCALE + BigInt((m[2] ?? '').padEnd(7, '0'));
}

export function fromStroops(n: bigint): string {
  return `${n / SCALE}.${(n % SCALE).toString().padStart(7, '0')}`;
}

/** fee = amount * bps / 10000 (rounded half-up to a stroop) + fixed. Payer pays gross; merchant nets amount. */
export function calculateFee(amount: string, feeBps: number, feeFixed: string) {
  const a = toStroops(amount);
  if (a <= 0n) throw new Error('amount must be positive');
  const fee = (a * BigInt(feeBps) + 5000n) / 10000n + toStroops(feeFixed);
  return { amount: fromStroops(a), fee: fromStroops(fee), gross: fromStroops(a + fee), net: fromStroops(a) };
}
