-- Velo core schema. Amounts are NUMERIC(18,7): Stellar's 7-decimal precision, never floats.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE merchants (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email           TEXT NOT NULL UNIQUE,
  password_hash   TEXT NOT NULL,
  name            TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  tier            TEXT NOT NULL DEFAULT 'standard' CHECK (tier IN ('standard','pro','enterprise')),
  fee_bps         INT NOT NULL DEFAULT 50 CHECK (fee_bps >= 0),
  fee_fixed_usdc  NUMERIC(18,7) NOT NULL DEFAULT 0.25 CHECK (fee_fixed_usdc >= 0),
  stellar_address TEXT,            -- payout address (G...), needs a USDC trustline
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One global sequence: every invoice gets a unique Stellar MEMO_ID / muxed id, race-free by construction.
CREATE SEQUENCE invoice_ref_seq START 1000;

CREATE TABLE invoices (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id  UUID NOT NULL REFERENCES merchants(id),
  description  TEXT NOT NULL DEFAULT '',
  amount_usdc  NUMERIC(18,7) NOT NULL CHECK (amount_usdc > 0),
  fee_usdc     NUMERIC(18,7) NOT NULL CHECK (fee_usdc >= 0),
  gross_usdc   NUMERIC(18,7) NOT NULL CHECK (gross_usdc = amount_usdc + fee_usdc),
  net_usdc     NUMERIC(18,7) NOT NULL CHECK (net_usdc = amount_usdc),
  ref          BIGINT NOT NULL UNIQUE DEFAULT nextval('invoice_ref_seq'),
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','expired','cancelled')),
  expires_at   TIMESTAMPTZ NOT NULL,
  paid_at      TIMESTAMPTZ,
  tx_hash      TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX invoices_merchant_page ON invoices (merchant_id, created_at DESC, id DESC);
CREATE INDEX invoices_pending_expiry ON invoices (expires_at) WHERE status = 'pending';

CREATE TABLE payment_events (
  id              BIGSERIAL PRIMARY KEY,
  paging_token    TEXT NOT NULL UNIQUE,   -- Horizon op id: idempotency key
  invoice_id      UUID REFERENCES invoices(id),
  payer_address   TEXT NOT NULL,
  amount_usdc     NUMERIC(18,7) NOT NULL,
  stellar_tx_hash TEXT NOT NULL,
  outcome         TEXT NOT NULL CHECK (outcome IN ('paid','underpaid','late','unmatched')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX payment_events_invoice ON payment_events (invoice_id);

CREATE TABLE settlements (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id UUID NOT NULL REFERENCES merchants(id),
  amount_usdc NUMERIC(18,7) NOT NULL CHECK (amount_usdc > 0),
  destination TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'submitting' CHECK (status IN ('submitting','completed','failed')),
  tx_hash     TEXT,
  error       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at  TIMESTAMPTZ
);

CREATE TABLE ledger_entries (
  id            BIGSERIAL PRIMARY KEY,
  invoice_id    UUID NOT NULL UNIQUE REFERENCES invoices(id),  -- one credit per invoice, ever
  merchant_id   UUID NOT NULL REFERENCES merchants(id),
  gross_usdc    NUMERIC(18,7) NOT NULL,
  fee_usdc      NUMERIC(18,7) NOT NULL,
  net_usdc      NUMERIC(18,7) NOT NULL,
  settlement_id UUID REFERENCES settlements(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ledger_unsettled ON ledger_entries (merchant_id) WHERE settlement_id IS NULL;

CREATE TABLE webhooks (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id UUID NOT NULL REFERENCES merchants(id),
  url         TEXT NOT NULL CHECK (url LIKE 'https://%' OR url LIKE 'http://%'),
  secret_enc  TEXT NOT NULL,          -- AES-256-GCM; we must be able to sign, so a hash is not enough
  events      TEXT[] NOT NULL DEFAULT '{invoice.paid}',
  active      BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE webhook_deliveries (
  id              BIGSERIAL PRIMARY KEY,
  webhook_id      UUID NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  event_type      TEXT NOT NULL,
  payload         JSONB NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','dead')),
  attempts        INT NOT NULL DEFAULT 0,
  next_retry_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  response_status INT,
  last_error      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX webhook_deliveries_due ON webhook_deliveries (next_retry_at) WHERE status = 'pending';

CREATE TABLE api_keys (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id  UUID NOT NULL REFERENCES merchants(id),
  key_hash     TEXT NOT NULL UNIQUE,   -- sha256 of the key; plaintext shown once
  prefix       TEXT NOT NULL,
  name         TEXT NOT NULL,
  last_used_at TIMESTAMPTZ,
  revoked_at   TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE reconciler_state (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
