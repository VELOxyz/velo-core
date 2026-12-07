use crate::Config;
use anyhow::Result;
use serde::Deserialize;
use sqlx::{PgPool, Row};
use tracing::{debug, info, warn};

#[derive(Debug, Deserialize)]
pub struct Record {
    pub paging_token: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub from: Option<String>,
    pub to: Option<String>,
    pub to_muxed_id: Option<String>,
    pub asset_code: Option<String>,
    pub asset_issuer: Option<String>,
    pub amount: Option<String>,
    pub transaction_hash: String,
    pub transaction: Option<Transaction>,
}

#[derive(Debug, Deserialize)]
pub struct Transaction {
    pub memo_type: Option<String>,
    pub memo: Option<String>,
}

#[derive(Debug, PartialEq)]
pub struct Incoming {
    pub payer: String,
    pub amount: String,
    /// invoice.ref from the muxed destination id or MEMO_ID
    pub reference: Option<i64>,
}

/// Is this an incoming USDC credit to the treasury? Pure, so it is unit-tested.
pub fn classify(r: &Record, cfg: &Config) -> Option<Incoming> {
    let is_payment = matches!(
        r.kind.as_str(),
        "payment" | "path_payment_strict_receive" | "path_payment_strict_send"
    );
    if !is_payment
        || r.to.as_deref() != Some(cfg.treasury.as_str())
        || r.asset_code.as_deref() != Some(cfg.asset_code.as_str())
        || r.asset_issuer.as_deref() != Some(cfg.asset_issuer.as_str())
    {
        return None;
    }
    let memo_id = r
        .transaction
        .as_ref()
        .filter(|t| t.memo_type.as_deref() == Some("id"))
        .and_then(|t| t.memo.as_deref());
    let reference = r
        .to_muxed_id
        .as_deref()
        .or(memo_id)
        .and_then(|s| s.parse::<u64>().ok())
        .and_then(|v| i64::try_from(v).ok());
    Some(Incoming {
        payer: r.from.clone()?,
        amount: r.amount.clone()?,
        reference,
    })
}

pub async fn load_cursor(pool: &PgPool) -> Result<String> {
    let v: Option<String> =
        sqlx::query_scalar("SELECT value FROM reconciler_state WHERE key = 'cursor'")
            .fetch_optional(pool)
            .await?;
    Ok(v.filter(|s| !s.is_empty()).unwrap_or_else(|| "now".into()))
}

const SAVE_CURSOR: &str =
    "INSERT INTO reconciler_state (key, value, updated_at) VALUES ('cursor', $1, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()";

pub async fn handle(pool: &PgPool, cfg: &Config, r: &Record) -> Result<()> {
    let Some(inc) = classify(r, cfg) else {
        sqlx::query(SAVE_CURSOR)
            .bind(&r.paging_token)
            .execute(pool)
            .await?;
        return Ok(());
    };
    let outcome = process(pool, r, &inc).await?;
    match outcome.as_str() {
        "paid" => {
            info!(paging_token = %r.paging_token, tx = %r.transaction_hash, amount = %inc.amount, reference = ?inc.reference, "payment matched")
        }
        "duplicate" => debug!(paging_token = %r.paging_token, "already processed"),
        o => {
            warn!(paging_token = %r.paging_token, tx = %r.transaction_hash, amount = %inc.amount, reference = ?inc.reference, outcome = o, "payment needs attention")
        }
    }
    Ok(())
}

/// Returns paid | underpaid | late | unmatched | duplicate.
pub async fn process(pool: &PgPool, r: &Record, inc: &Incoming) -> Result<String> {
    let mut tx = pool.begin().await?;
    let event_id: Option<i64> = sqlx::query_scalar(
        "INSERT INTO payment_events (paging_token, payer_address, amount_usdc, stellar_tx_hash, outcome)
         VALUES ($1, $2, $3::numeric, $4, 'unmatched') ON CONFLICT (paging_token) DO NOTHING RETURNING id",
    )
    .bind(&r.paging_token)
    .bind(&inc.payer)
    .bind(&inc.amount)
    .bind(&r.transaction_hash)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(event_id) = event_id else {
        tx.commit().await?;
        return Ok("duplicate".into());
    };

    let mut outcome = "unmatched";
    let mut invoice_id: Option<sqlx::types::Uuid> = None;
    if let Some(reference) = inc.reference {
        let row = sqlx::query(
            "SELECT id, status, ($2::numeric >= gross_usdc) AS enough FROM invoices WHERE ref = $1 FOR UPDATE",
        )
        .bind(reference)
        .bind(&inc.amount)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(row) = row {
            let id: sqlx::types::Uuid = row.get("id");
            let status: String = row.get("status");
            let enough: bool = row.get("enough");
            invoice_id = Some(id);
            // Money that arrives after expiry is still the merchant's money: an expired invoice can be paid.
            outcome = match (status.as_str(), enough) {
                ("pending" | "expired", true) => "paid",
                ("pending" | "expired", false) => "underpaid",
                _ => "late",
            };
            if outcome == "paid" {
                mark_paid(&mut tx, id, event_id, r, inc).await?;
            }
        }
    }
    sqlx::query("UPDATE payment_events SET invoice_id = $2, outcome = $3 WHERE id = $1")
        .bind(event_id)
        .bind(invoice_id)
        .bind(outcome)
        .execute(&mut *tx)
        .await?;
    sqlx::query(SAVE_CURSOR)
        .bind(&r.paging_token)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(outcome.into())
}

async fn mark_paid(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    id: sqlx::types::Uuid,
    event_id: i64,
    r: &Record,
    inc: &Incoming,
) -> Result<()> {
    sqlx::query("UPDATE invoices SET status = 'paid', paid_at = now(), tx_hash = $2 WHERE id = $1")
        .bind(id)
        .bind(&r.transaction_hash)
        .execute(&mut **tx)
        .await?;
    sqlx::query(
        "INSERT INTO ledger_entries (invoice_id, merchant_id, gross_usdc, fee_usdc, net_usdc)
         SELECT id, merchant_id, gross_usdc, fee_usdc, net_usdc FROM invoices WHERE id = $1
         ON CONFLICT (invoice_id) DO NOTHING",
    )
    .bind(id)
    .execute(&mut **tx)
    .await?;
    // Webhook outbox: delivered by the API's WebhookWorker.
    sqlx::query(
        "INSERT INTO webhook_deliveries (webhook_id, event_type, payload)
         SELECT w.id, 'invoice.paid', json_build_object(
           'id', 'evt_' || $2::text, 'type', 'invoice.paid', 'created', extract(epoch from now())::bigint,
           'data', json_build_object('invoice_id', i.id, 'amount_usdc', i.amount_usdc::text, 'gross_usdc', i.gross_usdc::text,
             'paid_usdc', $3::text, 'payer', $4::text, 'tx_hash', $5::text, 'paid_at', i.paid_at))
         FROM invoices i JOIN webhooks w ON w.merchant_id = i.merchant_id
         WHERE i.id = $1 AND w.active AND 'invoice.paid' = ANY(w.events)",
    )
    .bind(id)
    .bind(event_id)
    .bind(&inc.amount)
    .bind(&inc.payer)
    .bind(&r.transaction_hash)
    .execute(&mut **tx)
    .await?;
    // Delivered to API listeners only when this transaction commits.
    sqlx::query("SELECT pg_notify('invoice_events', json_build_object('invoice_id', $1::uuid, 'status', 'paid', 'tx_hash', $2::text)::text)")
        .bind(id)
        .bind(&r.transaction_hash)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const T: &str = "GTREASURY";
    fn cfg() -> Config {
        Config {
            database_url: std::env::var("TEST_DATABASE_URL").unwrap_or_default(),
            horizon_url: String::new(),
            treasury: T.into(),
            asset_code: "USDC".into(),
            asset_issuer: "GISSUER".into(),
        }
    }
    fn rec(v: serde_json::Value) -> Record {
        let mut base = serde_json::json!({
            "paging_token": "1", "type": "payment", "from": "GPAYER", "to": T, "asset_type": "credit_alphanum4",
            "asset_code": "USDC", "asset_issuer": "GISSUER", "amount": "10.7500000", "transaction_hash": "abc",
            "transaction": {"memo_type": "id", "memo": "1001"}
        });
        base.as_object_mut()
            .unwrap()
            .extend(v.as_object().unwrap().clone());
        serde_json::from_value(base).unwrap()
    }

    #[test]
    fn memo_id_payment_matches() {
        let i = classify(&rec(serde_json::json!({})), &cfg()).unwrap();
        assert_eq!(
            i,
            Incoming {
                payer: "GPAYER".into(),
                amount: "10.7500000".into(),
                reference: Some(1001)
            }
        );
    }

    #[test]
    fn muxed_id_wins_over_memo() {
        let i = classify(&rec(serde_json::json!({"to_muxed_id": "42"})), &cfg()).unwrap();
        assert_eq!(i.reference, Some(42));
    }

    #[test]
    fn text_memo_and_overflow_give_no_reference() {
        let r = rec(serde_json::json!({"transaction": {"memo_type": "text", "memo": "1001"}}));
        assert_eq!(classify(&r, &cfg()).unwrap().reference, None);
        let r = rec(serde_json::json!({"to_muxed_id": "18446744073709551615"}));
        assert_eq!(classify(&r, &cfg()).unwrap().reference, None);
    }

    #[test]
    fn ignores_wrong_asset_outgoing_and_non_payments() {
        assert!(classify(&rec(serde_json::json!({"asset_issuer": "GFAKE"})), &cfg()).is_none());
        assert!(classify(&rec(serde_json::json!({"asset_code": "USDT"})), &cfg()).is_none());
        assert!(classify(&rec(serde_json::json!({"to": "GMERCHANT"})), &cfg()).is_none());
        assert!(classify(&rec(serde_json::json!({"type": "create_account"})), &cfg()).is_none());
    }

    /// Money path against a real Postgres (migrated). Skipped unless TEST_DATABASE_URL is set.
    #[tokio::test]
    async fn db_flow_paid_underpaid_duplicate_late() -> Result<()> {
        let Ok(url) = std::env::var("TEST_DATABASE_URL") else {
            return Ok(());
        };
        let pool = PgPool::connect(&url).await?;
        let suffix = format!(
            "{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)?
                .as_nanos()
        );
        let merchant: sqlx::types::Uuid = sqlx::query_scalar(
            "INSERT INTO merchants (email, password_hash, name) VALUES ($1, 'x', 'T') RETURNING id",
        )
        .bind(format!("t{suffix}@example.com"))
        .fetch_one(&pool)
        .await?;
        sqlx::query("INSERT INTO webhooks (merchant_id, url, secret_enc) VALUES ($1, 'https://example.com/h', 'x')")
            .bind(merchant).execute(&pool).await?;
        let reference: i64 = sqlx::query_scalar(
            "INSERT INTO invoices (merchant_id, amount_usdc, fee_usdc, gross_usdc, net_usdc, expires_at)
             VALUES ($1, 10, 0.75, 10.75, 10, now() + interval '1 hour') RETURNING ref")
            .bind(merchant).fetch_one(&pool).await?;
        let mk = |tok: &str, amount: &str| {
            rec(serde_json::json!({
            "paging_token": format!("{suffix}-{tok}"), "amount": amount,
            "transaction": {"memo_type": "id", "memo": reference.to_string()}}))
        };

        let under = mk("a", "10.7499999");
        assert_eq!(
            process(&pool, &under, &classify(&under, &cfg()).unwrap()).await?,
            "underpaid"
        );
        let ok = mk("b", "10.7500000");
        assert_eq!(
            process(&pool, &ok, &classify(&ok, &cfg()).unwrap()).await?,
            "paid"
        );
        assert_eq!(
            process(&pool, &ok, &classify(&ok, &cfg()).unwrap()).await?,
            "duplicate"
        );
        let again = mk("c", "10.75");
        assert_eq!(
            process(&pool, &again, &classify(&again, &cfg()).unwrap()).await?,
            "late"
        );

        let (status, credits, deliveries): (String, i64, i64) = sqlx::query_as(
            "SELECT i.status, (SELECT count(*) FROM ledger_entries WHERE invoice_id = i.id),
                    (SELECT count(*) FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id WHERE w.merchant_id = i.merchant_id)
             FROM invoices i WHERE ref = $1")
            .bind(reference).fetch_one(&pool).await?;
        assert_eq!((status.as_str(), credits, deliveries), ("paid", 1, 1));
        Ok(())
    }
}
