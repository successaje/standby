#![no_std]
//! Standby vault v2 — provider commitments.
//!
//! Providers (issuer-approved buyers) commit debt-asset capital at a discount they choose. Withdrawals
//! need a notice period, so committed capital is really standby. `execute` (keeper-callable, no auth)
//! fills a Blend v2 user-liquidation auction from the cheapest provider with enough available capital,
//! in one `submit_with_allowance`, sending the seized collateral straight to that provider.
//!
//! Spike limits: one debt asset per vault; the discount orders the queue but is not yet enforced against
//! an oracle price (the fill gate is the auction ledger offset).
use soroban_sdk::{
    contract, contractclient, contracterror, contractimpl, symbol_short, contracttype, panic_with_error, token, vec,
    Address, Env, Map, Vec,
};

#[contracttype]
#[derive(Clone)]
pub struct Request {
    pub request_type: u32,
    pub address: Address,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone)]
pub struct AuctionData {
    pub bid: Map<Address, i128>,
    pub lot: Map<Address, i128>,
    pub block: u32,
}

#[contractclient(name = "PoolClient")]
pub trait Pool {
    fn get_auction(e: Env, auction_type: u32, user: Address) -> AuctionData;
    fn submit_with_allowance(e: Env, from: Address, spender: Address, to: Address, requests: Vec<Request>) -> soroban_sdk::Val;
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum StandbyError {
    TooEarly = 1,
    NoCapacity = 2,
    BadAmount = 3,
    BadDiscount = 4,
    NoticeNotOver = 5,
    NothingPending = 6,
    NotProvider = 7,
}

#[contracttype]
#[derive(Clone)]
pub struct Commitment {
    pub amount: i128,       // capital in the vault, including any amount under notice
    pub discount_bps: u32,  // the provider's quote; lower discounts fill first
    pub pending: i128,      // amount under withdrawal notice (no longer counts as standby)
    pub unlock: u32,        // ledger at which `pending` can be withdrawn
    pub filled: i128,       // total debt asset spent on fills
    pub seized: i128,       // total collateral received from fills
    pub fills: u32,
}

#[contracttype]
#[derive(Clone)]
pub struct Coverage {
    pub committed: i128,
    pub available: i128,
    pub under_notice: i128,
    pub providers: u32,
}

#[contracttype]
enum Key {
    Asset,
    Notice,
    Providers,
    Commit(Address),
}

/// Blend v2: the lot ramps 0 -> 100% over the first 200 ledgers, then the bid decays.
pub const MIN_FILL_OFFSET: u32 = 195;
pub const MAX_DISCOUNT_BPS: u32 = 1_000;

#[contract]
pub struct StandbyVault;

fn asset(e: &Env) -> Address { e.storage().instance().get(&Key::Asset).unwrap() }
fn load(e: &Env, p: &Address) -> Option<Commitment> { e.storage().persistent().get(&Key::Commit(p.clone())) }
fn store(e: &Env, p: &Address, c: &Commitment) {
    e.storage().persistent().set(&Key::Commit(p.clone()), c);
    e.storage().persistent().extend_ttl(&Key::Commit(p.clone()), 100_000, 500_000);
}
fn providers(e: &Env) -> Vec<Address> { e.storage().instance().get(&Key::Providers).unwrap_or(vec![e]) }
fn bump(e: &Env) { e.storage().instance().extend_ttl(100_000, 500_000); }

#[contractimpl]
impl StandbyVault {
    pub fn __constructor(e: Env, debt_asset: Address, notice_ledgers: u32) {
        e.storage().instance().set(&Key::Asset, &debt_asset);
        e.storage().instance().set(&Key::Notice, &notice_ledgers);
    }

    /// Add capital at a discount. Re-committing re-prices the provider's whole commitment.
    pub fn commit(e: Env, provider: Address, amount: i128, discount_bps: u32) -> Commitment {
        provider.require_auth();
        if amount <= 0 { panic_with_error!(&e, StandbyError::BadAmount); }
        if discount_bps > MAX_DISCOUNT_BPS { panic_with_error!(&e, StandbyError::BadDiscount); }
        token::Client::new(&e, &asset(&e)).transfer(&provider, &e.current_contract_address(), &amount);
        let mut c = load(&e, &provider).unwrap_or(Commitment { amount: 0, discount_bps, pending: 0, unlock: 0, filled: 0, seized: 0, fills: 0 });
        if c.amount == 0 && c.fills == 0 {
            let mut ps = providers(&e);
            if !ps.contains(&provider) { ps.push_back(provider.clone()); e.storage().instance().set(&Key::Providers, &ps); }
        }
        c.amount += amount;
        c.discount_bps = discount_bps;
        store(&e, &provider, &c);
        bump(&e);
        c
    }

    /// Start the notice period for `amount`. It stops counting as standby capital immediately.
    pub fn request_withdraw(e: Env, provider: Address, amount: i128) -> Commitment {
        provider.require_auth();
        let mut c = load(&e, &provider).unwrap_or_else(|| panic_with_error!(&e, StandbyError::NotProvider));
        if amount <= 0 || amount > c.amount - c.pending { panic_with_error!(&e, StandbyError::BadAmount); }
        let notice: u32 = e.storage().instance().get(&Key::Notice).unwrap();
        c.pending += amount;
        c.unlock = e.ledger().sequence() + notice;
        store(&e, &provider, &c);
        c
    }

    pub fn withdraw(e: Env, provider: Address) -> i128 {
        provider.require_auth();
        let mut c = load(&e, &provider).unwrap_or_else(|| panic_with_error!(&e, StandbyError::NotProvider));
        if c.pending == 0 { panic_with_error!(&e, StandbyError::NothingPending); }
        if e.ledger().sequence() < c.unlock { panic_with_error!(&e, StandbyError::NoticeNotOver); }
        let out = c.pending;
        token::Client::new(&e, &asset(&e)).transfer(&e.current_contract_address(), &provider, &out);
        c.amount -= out;
        c.pending = 0;
        store(&e, &provider, &c);
        out
    }

    pub fn get_commitment(e: Env, provider: Address) -> Option<Commitment> { load(&e, &provider) }
    pub fn providers(e: Env) -> Vec<Address> { providers(&e) }
    pub fn notice(e: Env) -> u32 { e.storage().instance().get(&Key::Notice).unwrap() }

    pub fn coverage(e: Env) -> Coverage {
        let mut cov = Coverage { committed: 0, available: 0, under_notice: 0, providers: 0 };
        for p in providers(&e).iter() {
            if let Some(c) = load(&e, &p) {
                cov.committed += c.amount;
                cov.under_notice += c.pending;
                cov.available += c.amount - c.pending;
                if c.amount - c.pending > 0 { cov.providers += 1; }
            }
        }
        cov
    }

    /// Ledgers until Standby is willing to fill (0 = now).
    pub fn wait(e: Env, pool: Address, user: Address) -> u32 {
        let a = PoolClient::new(&e, &pool).get_auction(&0, &user);
        MIN_FILL_OFFSET.saturating_sub(e.ledger().sequence().saturating_sub(a.block))
    }

    /// Keeper-callable. Fills `user`'s auction from the cheapest provider with enough available capital.
    pub fn execute(e: Env, pool: Address, user: Address, collateral: Address) -> Address {
        if Self::wait(e.clone(), pool.clone(), user.clone()) > 0 { panic_with_error!(&e, StandbyError::TooEarly); }
        let debt_asset = asset(&e);
        let auction = PoolClient::new(&e, &pool).get_auction(&0, &user);
        // dTokens -> underlying is >= 1:1; 10% headroom covers accrued interest for the capacity check.
        let need = auction.bid.get(debt_asset.clone()).unwrap_or(0) * 11 / 10;

        let mut best: Option<(Address, Commitment)> = None;
        for p in providers(&e).iter() {
            if let Some(c) = load(&e, &p) {
                if c.amount - c.pending >= need && best.as_ref().map_or(true, |(_, b)| c.discount_bps < b.discount_bps) {
                    best = Some((p.clone(), c));
                }
            }
        }
        let (provider, mut c) = best.unwrap_or_else(|| panic_with_error!(&e, StandbyError::NoCapacity));

        let me = e.current_contract_address();
        let debt = token::Client::new(&e, &debt_asset);
        let coll = token::Client::new(&e, &collateral);
        let cap = c.amount - c.pending;
        let debt_before = debt.balance(&me);
        let coll_before = coll.balance(&provider);
        debt.approve(&me, &pool, &cap, &(e.ledger().sequence() + 10));
        let reqs = vec![
            &e,
            Request { request_type: 6, address: user.clone(), amount: 100 },
            Request { request_type: 5, address: debt_asset.clone(), amount: cap },
            Request { request_type: 3, address: collateral.clone(), amount: i128::MAX },
        ];
        PoolClient::new(&e, &pool).submit_with_allowance(&me, &me, &provider, &reqs);
        let spent = debt_before - debt.balance(&me);
        let seized = coll.balance(&provider) - coll_before;
        debt.approve(&me, &pool, &0, &e.ledger().sequence());

        c.amount -= spent;
        c.filled += spent;
        c.seized += seized;
        c.fills += 1;
        store(&e, &provider, &c);
        e.events().publish((symbol_short!("sb_fill"), user, provider.clone()), (spent, seized));
        provider
    }
}
