//! Velo reconciler: streams treasury payments from Horizon and marks invoices paid.
//! Every effect of one payment (event row, invoice status, ledger credit, webhook outbox rows,
//! NOTIFY, cursor) commits in ONE transaction, keyed by Horizon's paging_token, so replays are no-ops.

mod processor;

use anyhow::{Context, Result};
use futures_util::StreamExt;
use std::time::Duration;
use tracing::{info, warn};

#[derive(Clone, Debug)]
pub struct Config {
    pub database_url: String,
    pub horizon_url: String,
    pub treasury: String,
    pub asset_code: String,
    pub asset_issuer: String,
}

fn env(k: &str) -> Result<String> {
    std::env::var(k).with_context(|| format!("missing env {k}"))
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .json()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();
    let cfg = Config {
        database_url: env("DATABASE_URL")?,
        horizon_url: std::env::var("HORIZON_URL")
            .unwrap_or_else(|_| "https://horizon-testnet.stellar.org".into()),
        treasury: env("TREASURY_PUBLIC_KEY")?,
        asset_code: std::env::var("USDC_ASSET_CODE").unwrap_or_else(|_| "USDC".into()),
        asset_issuer: env("USDC_ASSET_ISSUER")?,
    };
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(4)
        .connect(&cfg.database_url)
        .await?;
    info!(treasury = %cfg.treasury, "reconciler starting");

    let mut backoff = 1u64;
    loop {
        tokio::select! {
            r = stream_once(&cfg, &pool) => match r {
                Ok(()) => { backoff = 1; warn!("horizon stream ended; reconnecting"); }
                Err(e) => { warn!(error = %e, backoff, "horizon stream error; reconnecting"); }
            },
            _ = tokio::signal::ctrl_c() => { info!("shutting down"); return Ok(()); }
        }
        tokio::time::sleep(Duration::from_secs(backoff)).await;
        backoff = (backoff * 2).min(30);
    }
}

async fn stream_once(cfg: &Config, pool: &sqlx::PgPool) -> Result<()> {
    let cursor = processor::load_cursor(pool).await?;
    let url = format!(
        "{}/accounts/{}/payments?cursor={}&join=transactions",
        cfg.horizon_url.trim_end_matches('/'),
        cfg.treasury,
        cursor
    );
    info!(%cursor, "connecting to horizon");
    let resp = reqwest::Client::new()
        .get(&url)
        .header("Accept", "text/event-stream")
        .send()
        .await?
        .error_for_status()?;
    let mut body = resp.bytes_stream();
    let mut buf = String::new();
    while let Some(chunk) = body.next().await {
        buf.push_str(&String::from_utf8_lossy(&chunk?));
        while let Some(end) = buf.find("\n\n") {
            let event: String = buf.drain(..end + 2).collect();
            for line in event.lines() {
                if let Some(data) = line.strip_prefix("data: ") {
                    // Horizon sends `"hello"` / `"byebye"` string frames; only objects are records.
                    if let Ok(serde_json::Value::Object(_)) =
                        serde_json::from_str::<serde_json::Value>(data)
                    {
                        let record: processor::Record = serde_json::from_str(data)?;
                        processor::handle(pool, cfg, &record).await?;
                    }
                }
            }
        }
    }
    Ok(())
}
