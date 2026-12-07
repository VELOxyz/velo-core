import { calculateFee, fromStroops, toStroops } from './money';

test.each([
  ['standard', '100', 50, '0.25', '0.7500000', '100.7500000'],
  ['pro', '100', 30, '0.10', '0.4000000', '100.4000000'],
  ['tiny', '0.0000001', 50, '0', '0.0000000', '0.0000001'],
  ['rounding', '0.0001', 50, '0', '0.0000005', '0.0001005'],
  ['large', '1000000', 50, '0.25', '5000.2500000', '1005000.2500000'],
])('%s', (_n, amount, bps, fixed, fee, gross) => {
  const r = calculateFee(amount, bps, fixed);
  expect(r.fee).toBe(fee);
  expect(r.gross).toBe(gross);
  expect(toStroops(r.net)).toBe(toStroops(amount));
});

test('rejects bad input', () => {
  for (const bad of ['0', '-1', '1.12345678', 'abc', '1e5', '']) expect(() => calculateFee(bad, 50, '0')).toThrow();
});

test('roundtrip', () => expect(fromStroops(toStroops('12.34'))).toBe('12.3400000'));
