//! VeloPay: non-custodial invoice payment. One call moves USDC from the payer straight to the
//! merchant and the Velo fee to the fee address, atomically; Velo never holds merchant funds.
//!
//! The contract deliberately stores no invoices. The payer's wallet shows exactly who gets what,
//! and the off-chain reconciler checks each `paid` event against the invoice (merchant, amount,
//! fee); a mismatch is recorded, not credited. Storing invoice state on-chain would let anyone
//! "use up" an invoice ref with a dust payment and block the real payer.
//!
//! Immutable by design: no admin, no upgrade. To change the token or fee address, deploy a new one.
#![no_std]
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Env,
};

#[contracttype]
#[derive(Clone)]
enum Key {
    Token,
    FeeTo,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    InvalidAmount = 1,
}

/// Topics: ("paid", invoice_ref, merchant). Data: {payer, amount, fee}.
#[contractevent(topics = ["paid"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Paid {
    #[topic]
    pub invoice_ref: u64,
    #[topic]
    pub merchant: Address,
    pub payer: Address,
    pub amount: i128,
    pub fee: i128,
}

const DAY: u32 = 17_280; // ledgers, ~5s each

#[contract]
pub struct VeloPay;

#[contractimpl]
impl VeloPay {
    pub fn __constructor(env: Env, token: Address, fee_to: Address) {
        let s = env.storage().instance();
        s.set(&Key::Token, &token);
        s.set(&Key::FeeTo, &fee_to);
    }

    /// Pay invoice `invoice_ref`: `amount` to `merchant` and `fee` to the fee address, both or neither.
    pub fn pay(
        env: Env,
        payer: Address,
        merchant: Address,
        invoice_ref: u64,
        amount: i128,
        fee: i128,
    ) -> Result<(), Error> {
        payer.require_auth();
        if amount <= 0 || fee < 0 {
            return Err(Error::InvalidAmount);
        }
        let s = env.storage().instance();
        let token: Address = s.get(&Key::Token).unwrap();
        let fee_to: Address = s.get(&Key::FeeTo).unwrap();
        s.extend_ttl(30 * DAY, 120 * DAY);

        let t = token::Client::new(&env, &token);
        t.transfer(&payer, &merchant, &amount);
        if fee > 0 {
            t.transfer(&payer, &fee_to, &fee);
        }
        Paid {
            invoice_ref,
            merchant,
            payer,
            amount,
            fee,
        }
        .publish(&env);
        Ok(())
    }

    /// (token, fee_to), so anyone can check where fees go before paying.
    pub fn config(env: Env) -> (Address, Address) {
        let s = env.storage().instance();
        (s.get(&Key::Token).unwrap(), s.get(&Key::FeeTo).unwrap())
    }
}

#[cfg(test)]
mod test;
