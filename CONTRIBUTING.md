# Contributing to Velo

Thanks for helping. Velo moves money, so the bar is: small PRs, tests for every behaviour change, no surprises.

## Pick an issue

1. Find an open issue (labels: `good first issue`, `complexity: trivial|medium|high`, `soroban`).
2. Comment that you want it. Wait to be assigned before starting, so two people don't build the same thing.
3. Ask questions in the issue. A short plan in a comment before a big change saves a rewrite.

## Set up

Needs Node 22+, Rust stable, Docker (for Postgres) and, for the contract, `stellar-cli` v30+.

```bash
docker compose up -d                        # Postgres on :5432
cp .env.example .env                        # fill in testnet keys, see README
cd backend && npm ci && npm run migrate && npm test
cd ../reconciler && cargo test              # set TEST_DATABASE_URL to run the DB test too
cd ../contracts/velo-pay && cargo test && stellar contract build
```

## Pull requests

- One issue per PR; reference it (`Closes #12`).
- CI must be green: `tsc`, `npm test`, `cargo fmt --check`, `cargo clippy -D warnings`, `cargo test`, contract build.
- Money code (reconciler, settlement, ledger, contract) needs a test that fails without your change.
- Never commit secrets or a real `.env`. Testnet keys only.
- Amounts are `NUMERIC(18,7)` / stroops (`i128`). No floats anywhere near money.

## Security issues

Don't open a public issue. See [SECURITY.md](SECURITY.md).
