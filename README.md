# Velo core

[![ci](https://github.com/daniel6yi8-gif/velo-core/actions/workflows/ci.yml/badge.svg)](https://github.com/daniel6yi8-gif/velo-core/actions/workflows/ci.yml)
![network: Stellar testnet](https://img.shields.io/badge/network-Stellar%20testnet-blue)
![license: MIT](https://img.shields.io/badge/license-MIT-green)

USDC invoicing and checkout on Stellar. A merchant creates an invoice, the payer scans a QR code or pays with Freighter, and the invoice flips to **Paid** about five seconds later.

**Why Stellar:** ~5 s finality and sub-cent fees make per-invoice USDC payments practical; `MEMO_ID` and muxed accounts identify invoices without a new address per payment; and a Soroban contract ([`contracts/velo-pay`](contracts/velo-pay)) splits each payment between merchant and fee atomically, so merchant funds never have to pass through Velo (contract live on testnet; checkout integration in progress).

**Proof it runs (testnet):**
- Classic flow end to end: invoice → SEP-7/Freighter payment → reconciler match → checkout flips to Paid → signed webhook → daily settlement.
- Soroban flow: [`velo-pay` contract](https://stellar.expert/explorer/testnet/contract/CDZ4HUMS3PW7CDPXB5QELHFCYJPBKBAM6ZCUJQCIRI3IYAZHOYBLKZMK), [first split payment](https://stellar.expert/explorer/testnet/tx/feb033bf86102e4af9bba7340aced19692369902cb4b66bc4e17528c19967e1e) (merchant +12.50, fee +0.3125, one transaction).

> Status: **testnet only.** Not ready for real money: see [Before mainnet](#before-mainnet). Want to help? See [CONTRIBUTING.md](CONTRIBUTING.md) and the [roadmap](#roadmap).

Velo is split into three repos:

| Repo | What |
|---|---|
| [velo-core](https://github.com/daniel6yi8-gif/velo-core) | API (NestJS), Horizon reconciler (Rust), Postgres schema |
| [velo-dashboard](https://github.com/daniel6yi8-gif/velo-dashboard) | Merchant dashboard + hosted checkout (`/pay/:id`), Next.js |
| [velo-sdk](https://github.com/daniel6yi8-gif/velo-sdk) | `@velo/pay`: create invoices, verify webhooks |

## How a payment flows

```
payer wallet ──USDC + MEMO_ID──▶ treasury account (Stellar)
                                      │ Horizon SSE
                                      ▼
                         reconciler (Rust) ── one Postgres transaction per payment:
                           payment_event · invoice=paid · ledger credit · webhook outbox rows
                           · NOTIFY · cursor          (keyed by Horizon paging_token → replay-safe)
                                      │
            API (NestJS) ◀── LISTEN ──┘──▶ SSE to checkout page ("Paid ✓")
                 ├─ webhook worker: signs + delivers outbox rows, retries 1/5/30/120/720 min
                 └─ settlement (02:00 daily): treasury ──net USDC──▶ merchant payout address
```

| Dir | What | Stack |
|---|---|---|
| `db/migrations` | Schema. Money is `NUMERIC(18,7)` everywhere. | PostgreSQL |
| `backend` | Auth, API keys, invoices, checkout API, SSE, webhooks, settlement | NestJS 11, pg, stellar-sdk |
| `reconciler` | Horizon payment stream → invoice matching | Rust, tokio, sqlx |
| `contracts/velo-pay` | Non-custodial payment: payer → merchant + fee in one atomic call | Rust, soroban-sdk 30 |

Each invoice gets a unique numeric `ref` (a global Postgres sequence, so no race). Payers send to the treasury with `MEMO_ID = ref`. The reconciler also accepts muxed (`M...`) destinations, using Horizon's `to_muxed_id`.

## Run it locally (testnet)

The dashboard and checkout live in [velo-dashboard](https://github.com/daniel6yi8-gif/velo-dashboard); point its `NEXT_PUBLIC_API_URL` at this API.

Needs Node 22+, Rust stable, Postgres 15+ (`docker compose up -d` gives you one), and the `stellar` CLI.

```bash
cp .env.example .env        # fill in secrets and keys (see below)
cd backend && npm ci && npm run migrate && npm run dev       # :3001
cd reconciler && set -a && . ../.env && set +a && cargo run --release
```

To create testnet accounts and a test USDC asset with your own issuer (Circle's testnet faucet is web-only):

```bash
for k in velo-issuer velo-treasury velo-payer; do stellar keys generate $k --network testnet --fund; done
for k in velo-treasury velo-payer; do stellar tx new change-trust --source $k --line USDC:$(stellar keys address velo-issuer) --network testnet; done
stellar tx new payment --source velo-issuer --destination velo-payer --asset USDC:$(stellar keys address velo-issuer) --amount 10000000000 --network testnet
```

Then set `TREASURY_PUBLIC_KEY`, `TREASURY_SECRET` and `USDC_ASSET_ISSUER` in `.env`. Run one settlement pass with `cd backend && npm run settle`.

## Non-custodial payments: `contracts/velo-pay` (testnet, not wired in yet)

The classic flow above is custodial: money sits in Velo's treasury until settlement. `velo-pay` removes that. One contract call moves `amount` from the payer straight to the merchant and `fee` to Velo's fee address, both or neither, and emits `("paid", invoice_ref, merchant) → {payer, amount, fee}`.

- **Stores no invoices.** The payer's wallet shows exactly who gets what; the reconciler checks every event against the invoice. On-chain invoice state would let anyone burn an invoice ref with a dust payment.
- **Immutable.** No admin, no upgrade path. `config()` returns `(token, fee_to)` so anyone can check where fees go.
- **Trade-off:** payers must call a contract (Freighter, SEP-7 `tx` links). Exchange withdrawals can't, so the classic MEMO_ID path stays as the fallback.

| Testnet | |
|---|---|
| `velo-pay` | `CDZ4HUMS3PW7CDPXB5QELHFCYJPBKBAM6ZCUJQCIRI3IYAZHOYBLKZMK` |
| Test USDC (SAC) | `CD2QTFLVNTLPVEYWGFOD6YPWIKQGGXYTSWB7OC3DMBHW6IHAATOC62JW` |
| Verified | [pay 12.50 + 0.3125 fee](https://stellar.expert/explorer/testnet/contract/CDZ4HUMS3PW7CDPXB5QELHFCYJPBKBAM6ZCUJQCIRI3IYAZHOYBLKZMK): merchant +12.50, fee address +0.3125, payer −12.8125; a payment to an account without a USDC trustline reverts and moves nothing. |

```bash
cd contracts/velo-pay
cargo test                      # 7 tests: split, auth on exact terms, bad amounts, atomic revert
stellar contract build          # needs stellar-cli v30+
stellar contract deploy --wasm target/wasm32v1-none/release/velo_pay.wasm --source <key> --network testnet \
  -- --token <USDC SAC id> --fee_to <fee G-address>
```

Needs an audit before mainnet.

## API

Dashboard calls use an httpOnly `velo_session` cookie. Server-to-server calls use `Authorization: Bearer sk_test_…`.

| | |
|---|---|
| `POST /auth/register` · `POST /auth/login` · `POST /auth/logout` · `GET/PATCH /me` | session; `PATCH /me {stellar_address}` sets the payout address |
| `POST/GET /api-keys` · `DELETE /api-keys/:id` | the key is shown once; only its sha256 is stored |
| `POST /invoices {amount_usdc:"12.50", description?, expires_in_minutes?}` | fee: standard is 50 bps + 0.25, pro is 30 bps + 0.10. **The payer pays the fee.** |
| `GET /invoices?cursor&limit&status` · `GET /invoices/:id` · `POST /invoices/:id/cancel` | cursor pagination |
| `GET /public/invoices/:id` · `…/prepare-tx?payer=G…` · `…/events` (SSE) | checkout; no auth, no merchant PII |
| `POST/GET /webhooks` · `GET /webhooks/:id/deliveries` · `POST /webhooks/deliveries/:id/retry` | the secret is shown once and stored encrypted (AES-256-GCM) |
| `GET /settlements` | unsettled balance and payout history |

Webhooks are signed with `x-velo-signature: t=<unix>,v1=<hmac-sha256("t.body")>`. Verify them with [`@velo/pay`](https://github.com/daniel6yi8-gif/velo-sdk):

```ts
import { VeloClient } from '@velo/pay';
const velo = new VeloClient({ apiKey: process.env.VELO_KEY!, baseUrl: 'https://api.example.com' });
const inv = await velo.invoices.create({ amount_usdc: '12.50', description: 'Order #42' });
// redirect the payer to inv.payment_url
const event = VeloClient.webhooks.construct(rawBody, req.headers['x-velo-signature'], process.env.VELO_WHSEC!);
```

## Money-safety properties (tested)

- **Exactly-once credit.** `payment_events.paging_token` is unique and `ledger_entries.invoice_id` is unique, so a replayed Horizon stream changes nothing (`reconciler` DB test).
- **Underpayments** are recorded and the invoice stays pending. **Payments after expiry** still mark the invoice paid, because the money is the merchant's. A **second payment** for a paid invoice is recorded as `late`, for a manual refund.
- **Settlement can't double-pay.** Ledger rows are attached to the settlement *before* submitting. A definite Horizon rejection releases them for the next run (verified live with `op_no_trust`). An ambiguous failure (timeout or 5xx) stays `submitting` and is never retried automatically.
- **Webhooks use an outbox.** Delivery rows are written in the same transaction as the payment, leased with `FOR UPDATE SKIP LOCKED`, and blocked from private IPs. Redirects are refused.

## Deliberately not built

The founders' bible asked for more than this. These were cut on purpose:

- **Soroban Treasury and Compliance contracts.** Payments land in a classic account, so a contract can't move those funds without the account's own signature, and Stellar's native multisig already provides threshold signing. The proposed `is_allowed` (allow-list AND not blocked) would reject every first-time payer. Publishing who you flagged on-chain is a liability, not a moat.
- **Redis.** Postgres `LISTEN/NOTIFY` (transactional, sent on commit) and an outbox table replace pub/sub and Streams.
- **KMS, Terraform, OpenTelemetry, Sentry, Postmark, docs site, widget script, refresh-token rotation, RLS.** Tenant isolation is enforced by `merchant_id` in every query instead.

## Roadmap

| Milestone | Status |
|---|---|
| Classic USDC checkout, reconciler, webhooks, settlement | ✅ live on testnet |
| `velo-pay` Soroban contract | ✅ deployed on testnet |
| Non-custodial checkout through `velo-pay` (reconciler reads contract events, checkout calls the contract) | 🚧 [open issues](https://github.com/daniel6yi8-gif/velo-core/issues?q=is%3Aissue+is%3Aopen+label%3Asoroban) |
| Partial payments, idempotent invoice creation, OpenAPI spec, metrics | 📋 [open issues](https://github.com/daniel6yi8-gif/velo-core/issues) |
| Contract audit, sanctions screening, mainnet | later |

## Before mainnet

1. **Regulatory.** Holding customer funds in a treasury and paying out later is custodial money transmission (FinCEN MSB plus state licenses in the US). Get a legal opinion, or switch to non-custodial: pay the merchant's own address directly and bill fees separately.
2. Treasury signing: native multisig or KMS. The API refuses to start with `TREASURY_SECRET` on mainnet.
3. Real sanctions screening (TRM, Chainalysis or similar) instead of `BLOCKED_ADDRESSES`.
4. Monitoring on reconciler lag (`/health` returns the cursor age) and on settlements stuck in `submitting`.
5. Partial payments are not summed. Two transfers that together cover an invoice leave it `underpaid`.

MIT licensed.
