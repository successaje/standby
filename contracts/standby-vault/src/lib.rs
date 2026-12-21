#![no_std]
//! Standby vault v5 — provider commitments, priced at each provider's quote, split across providers,
//! and aware of issuer freezes.
//!
//! Providers (issuer-approved buyers) commit debt-asset capital at a discount they choose. Withdrawals
//! need a notice period, so committed capital is really standby. `execute` (keeper-callable, no auth)
//! fills a Blend v2 user-liquidation auction by working down the queue from the cheapest provider: each
//! provider fills the share of the auction its capital covers (Blend fills a percent of what is left), and
//! each share is priced at that provider's own quote: the provider pays the debt and receives collateral worth
//! debt / (1 - discount) at the pool oracle's NAV. Any collateral beyond that goes back to the borrower, so
//! the borrower's liquidation cost is capped at the winning quote instead of whatever the auction gives.
//!
//! Freezes: Stellar issuers can deauthorize any holder of an AUTH_REVOCABLE asset. Before filling, the vault
//! reads authorization from the collateral's Stellar Asset Contract. A frozen provider is skipped (the fill
//! routes to the next quote instead of reverting); if the vault or the pool is frozen, the market for that
//! collateral is paused and `execute` refuses with `MarketPaused`. `market` reports the state.
//!
//! Spike limits: collateral must be a Stellar Asset Contract; one debt asset per vault; shares are whole percents of what is left; the oracle is the pool's own.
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

#[contracttype]
#[derive(Clone)]
pub struct PoolConfig {
    pub oracle: Address,
    pub min_collateral: i128,
    pub bstop_rate: u32,
    pub status: u32,
    pub max_positions: u32,
}

/// SEP-40 oracle types.
#[contracttype]
#[derive(Clone)]
pub enum Asset {
    Stellar(Address),
    Other(soroban_sdk::Symbol),
}

#[contracttype]
#[derive(Clone)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contractclient(name = "OracleClient")]
pub trait Oracle {
    fn lastprice(e: Env, asset: Asset) -> Option<PriceData>;
}

/// The authorization read of a Stellar Asset Contract.
#[contractclient(name = "SacClient")]
pub trait Sac {
    fn authorized(e: Env, id: Address) -> bool;
}

/// Market status for one collateral asset. `paused`: 0 open, 1 vault frozen, 2 pool frozen.
#[contracttype]
#[derive(Clone)]
pub struct Market {
    pub paused: u32,
    pub eligible: u32,      // providers with available capital and an authorized trustline
    pub frozen: u32,        // providers with available capital whose trustline the issuer froze
    pub capacity: i128,     // available capital of eligible providers
}

#[contractclient(name = "PoolClient")]
pub trait Pool {
    fn get_auction(e: Env, auction_type: u32, user: Address) -> AuctionData;
    fn get_config(e: Env) -> PoolConfig;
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
    NoPrice = 8,
    NothingOwed = 9,
    MarketPaused = 10,
}

#[contracttype]
#[derive(Clone)]
pub struct Commitment {
    pub amount: i128,       // capital in the vault, including any amount under notice
    pub discount_bps: u32,  // the provider's quote; lower discounts fill first
    pub pending: i128,      // amount under withdrawal notice (no longer counts as standby)
    pub unlock: u32,        // ledger at which `pending` can be withdrawn
    pub filled: i128,       // total debt asset spent on fills
    pub seized: i128,       // total collateral received from fills (priced at the quote)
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
    Owed(Address, Address), // (borrower, collateral): refund that could not be delivered at fill time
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

    /// Collateral the provider receives for `spent` debt at `discount_bps`, at the pool oracle's prices.
    pub fn quote(e: Env, pool: Address, collateral: Address, spent: i128, discount_bps: u32) -> i128 {
        price_out(&e, &pool, &asset(&e), &collateral, spent, discount_bps)
    }

    /// Refund collateral held for `user` because it could not be delivered at fill time.
    pub fn owed(e: Env, user: Address, collateral: Address) -> i128 {
        e.storage().persistent().get(&Key::Owed(user, collateral)).unwrap_or(0)
    }

    /// Anyone can push a held refund to the borrower once they can receive it again.
    pub fn claim_refund(e: Env, user: Address, collateral: Address) -> i128 {
        let k = Key::Owed(user.clone(), collateral.clone());
        let amt: i128 = e.storage().persistent().get(&k).unwrap_or(0);
        if amt == 0 { panic_with_error!(&e, StandbyError::NothingOwed); }
        token::Client::new(&e, &collateral).transfer(&e.current_contract_address(), &user, &amt);
        e.storage().persistent().remove(&k);
        amt
    }

    /// Freeze-aware market status for `collateral` in `pool`.
    pub fn market(e: Env, pool: Address, collateral: Address) -> Market {
        let paused = if !authorized(&e, &collateral, &e.current_contract_address()) { 1 }
            else if !authorized(&e, &collateral, &pool) { 2 } else { 0 };
        let mut m = Market { paused, eligible: 0, frozen: 0, capacity: 0 };
        for p in providers(&e).iter() {
            if let Some(c) = load(&e, &p) {
                let avail = c.amount - c.pending;
                if avail <= 0 { continue; }
                if authorized(&e, &collateral, &p) { m.eligible += 1; m.capacity += avail; } else { m.frozen += 1; }
            }
        }
        m
    }

    /// Keeper-callable. Fills `user`'s auction down the queue, cheapest quote first, each provider covering
    /// the share its available capital allows and paid at its own quote. Returns the providers that filled.
    pub fn execute(e: Env, pool: Address, user: Address, collateral: Address) -> Vec<Address> {
        if Self::wait(e.clone(), pool.clone(), user.clone()) > 0 { panic_with_error!(&e, StandbyError::TooEarly); }
        // The issuer froze the vault or the pool for this collateral: pause instead of failing halfway.
        let me0 = e.current_contract_address();
        if !authorized(&e, &collateral, &me0) || !authorized(&e, &collateral, &pool) {
            panic_with_error!(&e, StandbyError::MarketPaused);
        }
        let debt_asset = asset(&e);
        let pc = PoolClient::new(&e, &pool);
        let auction = pc.get_auction(&0, &user);
        // dTokens -> underlying is >= 1:1; 10% headroom covers accrued interest for the capacity check.
        let need = auction.bid.get(debt_asset.clone()).unwrap_or(0) * 11 / 10;

        // Plan: eligible providers (available capital, trustline not frozen), cheapest first (stable on ties: earlier commitment wins).
        let mut queue: Vec<Address> = vec![&e];
        let mut quotes: Vec<u32> = vec![&e];
        for p in providers(&e).iter() {
            if let Some(c) = load(&e, &p) {
                if c.amount - c.pending <= 0 { continue; }
                if !authorized(&e, &collateral, &p) { continue; } // frozen by the issuer: skip, don't revert
                let mut i = 0;
                while i < quotes.len() && quotes.get(i).unwrap() <= c.discount_bps { i += 1; }
                queue.insert(i, p.clone());
                quotes.insert(i, c.discount_bps);
            }
        }
        // Each provider takes the whole percent of what is left that its capital covers.
        let mut plan: Vec<(Address, u32)> = vec![&e];
        let mut left = need;
        for p in queue.iter() {
            if left <= 0 { break; }
            let c = load(&e, &p).unwrap();
            let avail = c.amount - c.pending;
            let pct: i128 = if avail >= left { 100 } else { avail * 100 / left };
            if pct == 0 { continue; }
            plan.push_back((p.clone(), pct as u32));
            left = if pct == 100 { 0 } else { left - (left * pct + 99) / 100 };
        }
        if left > 0 { panic_with_error!(&e, StandbyError::NoCapacity); }

        let me = e.current_contract_address();
        let debt = token::Client::new(&e, &debt_asset);
        let cl = token::Client::new(&e, &collateral);
        let mut filled: Vec<Address> = vec![&e];
        let mut refund = 0i128;
        for (provider, pct) in plan.iter() {
            let mut c = load(&e, &provider).unwrap();
            // 1. Fill this share, repay it from this provider's capital, withdraw its lot to the vault.
            let cap = c.amount - c.pending;
            let debt_before = debt.balance(&me);
            let coll_before = cl.balance(&me);
            debt.approve(&me, &pool, &cap, &(e.ledger().sequence() + 10));
            let reqs = vec![
                &e,
                Request { request_type: 6, address: user.clone(), amount: pct as i128 },
                Request { request_type: 5, address: debt_asset.clone(), amount: cap },
                Request { request_type: 3, address: collateral.clone(), amount: i128::MAX },
            ];
            pc.submit_with_allowance(&me, &me, &me, &reqs);
            let spent = debt_before - debt.balance(&me);
            let lot = cl.balance(&me) - coll_before;
            debt.approve(&me, &pool, &0, &e.ledger().sequence());

            // 2. This provider gets collateral worth `spent` at its own quote (all of its slice, if worth less).
            let seized = price_out(&e, &pool, &debt_asset, &collateral, spent, c.discount_bps).min(lot);
            cl.transfer(&me, &provider, &seized);
            refund += lot - seized;

            c.amount -= spent;
            c.filled += spent;
            c.seized += seized;
            c.fills += 1;
            store(&e, &provider, &c);
            e.events().publish((symbol_short!("sb_fill"), user.clone(), provider.clone()), (spent, seized, pct));
            filled.push_back(provider);
        }

        // 3. The rest goes back to the borrower. If they cannot receive it right now (for example the issuer
        //    froze their trustline), it is held for them and `claim_refund` delivers it later.
        if refund > 0 {
            if cl.try_transfer(&me, &user, &refund).is_err() {
                let k = Key::Owed(user.clone(), collateral.clone());
                let prev: i128 = e.storage().persistent().get(&k).unwrap_or(0);
                e.storage().persistent().set(&k, &(prev + refund));
                e.storage().persistent().extend_ttl(&k, 100_000, 500_000);
            }
            e.events().publish((symbol_short!("sb_refund"), user), refund);
        }
        filled
    }
}

/// Is `id` authorized to hold `token`, per its Stellar Asset Contract? If the read fails (no trustline, or a
/// token that is not a SAC) the answer is no, so a fill never routes collateral to someone who can't receive it.
fn authorized(e: &Env, token: &Address, id: &Address) -> bool {
    matches!(SacClient::new(e, token).try_authorized(id), Ok(Ok(true)))
}

fn price_out(e: &Env, pool: &Address, debt_asset: &Address, collateral: &Address, spent: i128, bps: u32) -> i128 {
    let oracle = OracleClient::new(e, &PoolClient::new(e, pool).get_config().oracle);
    let pd = oracle.lastprice(&Asset::Stellar(debt_asset.clone())).unwrap_or_else(|| panic_with_error!(e, StandbyError::NoPrice)).price;
    let pc = oracle.lastprice(&Asset::Stellar(collateral.clone())).unwrap_or_else(|| panic_with_error!(e, StandbyError::NoPrice)).price;
    if pd <= 0 || pc <= 0 { panic_with_error!(e, StandbyError::NoPrice); }
    let dd = token::Client::new(e, debt_asset).decimals();
    let cd = token::Client::new(e, collateral).decimals();
    // collateral_units = spent * pd / pc / (1 - bps), rescaled from debt decimals to collateral decimals
    let mut num = spent * pd * 10_000;
    let mut den = pc * (10_000 - bps as i128);
    if cd >= dd { num *= 10i128.pow(cd - dd); } else { den *= 10i128.pow(dd - cd); }
    num / den
}
