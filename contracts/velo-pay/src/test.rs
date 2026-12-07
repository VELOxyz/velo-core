use super::*;
use soroban_sdk::{
    testutils::{Address as _, Events as _, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    Address, Env, Event, IntoVal,
};

struct T {
    env: Env,
    pay: VeloPayClient<'static>,
    usdc: TokenClient<'static>,
    payer: Address,
    merchant: Address,
    fee_to: Address,
}

fn setup() -> T {
    let env = Env::default();
    let issuer = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(issuer);
    let (payer, merchant, fee_to) = (
        Address::generate(&env),
        Address::generate(&env),
        Address::generate(&env),
    );
    env.mock_all_auths();
    StellarAssetClient::new(&env, &sac.address()).mint(&payer, &10_000_000_000);
    let id = env.register(VeloPay, (sac.address(), fee_to.clone()));
    T {
        pay: VeloPayClient::new(&env, &id),
        usdc: TokenClient::new(&env, &sac.address()),
        env,
        payer,
        merchant,
        fee_to,
    }
}

#[test]
fn splits_atomically_and_emits_event() {
    let t = setup();
    // 12.50 USDC to the merchant, 0.3125 fee (7 decimals)
    t.pay
        .pay(&t.payer, &t.merchant, &1042, &125_000_000, &3_125_000);
    // read events before any other call: env.events() only holds the last invocation's
    let ev = Paid {
        invoice_ref: 1042,
        merchant: t.merchant.clone(),
        payer: t.payer.clone(),
        amount: 125_000_000,
        fee: 3_125_000,
    };
    let events = t.env.events().all();
    let last = events.events().last().unwrap().clone();
    assert_eq!(last, ev.to_xdr(&t.env, &t.pay.address));
    assert_eq!(t.usdc.balance(&t.merchant), 125_000_000);
    assert_eq!(t.usdc.balance(&t.fee_to), 3_125_000);
    assert_eq!(t.usdc.balance(&t.payer), 10_000_000_000 - 128_125_000);
}

#[test]
fn requires_payer_auth() {
    let t = setup();
    t.env.set_auths(&[]); // turn off mock_all_auths
    assert!(t.pay.try_pay(&t.payer, &t.merchant, &1, &10, &1).is_err());
    assert_eq!(t.usdc.balance(&t.merchant), 0);
}

#[test]
fn payer_auth_covers_exact_terms() {
    let t = setup();
    t.env.set_auths(&[]);
    // payer authorised these terms…
    let args = (t.payer.clone(), t.merchant.clone(), 7u64, 100i128, 1i128).into_val(&t.env);
    let auth = MockAuth {
        address: &t.payer,
        invoke: &MockAuthInvoke {
            contract: &t.pay.address,
            fn_name: "pay",
            args,
            sub_invokes: &[],
        },
    };
    // …so a different merchant (or amount) is rejected
    let thief = Address::generate(&t.env);
    assert!(t
        .pay
        .mock_auths(&[auth])
        .try_pay(&t.payer, &thief, &7, &100, &1)
        .is_err());
    assert_eq!(t.usdc.balance(&thief), 0);
}

#[test]
fn rejects_bad_amounts() {
    let t = setup();
    assert_eq!(
        t.pay.try_pay(&t.payer, &t.merchant, &1, &0, &1),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        t.pay.try_pay(&t.payer, &t.merchant, &1, &10, &-1),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        t.pay.try_pay(&t.payer, &t.merchant, &1, &-5, &10),
        Err(Ok(Error::InvalidAmount))
    );
}

#[test]
fn insufficient_funds_moves_nothing() {
    let t = setup();
    // merchant part fits, fee does not: the whole call must revert
    assert!(t
        .pay
        .try_pay(&t.payer, &t.merchant, &1, &10_000_000_000, &1)
        .is_err());
    assert_eq!(t.usdc.balance(&t.merchant), 0);
    assert_eq!(t.usdc.balance(&t.payer), 10_000_000_000);
}

#[test]
fn zero_fee_skips_fee_transfer() {
    let t = setup();
    t.pay.pay(&t.payer, &t.merchant, &1, &50, &0);
    assert_eq!(t.usdc.balance(&t.merchant), 50);
    assert_eq!(t.usdc.balance(&t.fee_to), 0);
}

#[test]
fn config_is_public() {
    let t = setup();
    assert_eq!(t.pay.config().1, t.fee_to);
}
