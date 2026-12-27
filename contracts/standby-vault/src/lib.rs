#![no_std]
//! Standby vault v7: committed liquidation capital for issuer-restricted collateral on Blend v2.
//!
//! Issuer-approved providers commit debt-asset capital to one market (a Blend pool and a collateral asset) at
//! a discount they choose. `execute` (anyone may call it) settles a Blend liquidation auction from that
//! capital, cheapest quote first. Collateral beyond the quotes covers any debt the auction wrote off, then goes to
//! the borrower.
//!
//! What the contract enforces:
//! - **Bound capital.** Capital only ever funds the market it was committed to, and a market's pool must have
//!   been deployed by the Blend factory this vault was created with. A look-alike pool cannot draw on it.
//! - **Quotes are minimums.** A provider never receives less than debt / (1 - discount), at the pool oracle's
//!   prices. If the auction cannot pay that yet, settlement waits; if a fill pays less, it reverts.
//! - **Cover holds during a liquidation.** Notice, or a worse quote, never applies to an auction that was already
//!   open. The notice period is at least as long as a Blend auction, so that capital cannot leave first.
//! - **Timing follows price.** Settlement opens at the first ledger where the auction meets every quote used,
//!   computed from the oracle price, the auction and the reserve rates.
//! - **Lenders before the borrower.** After ledger 200 Blend writes debt off. If that leaves lenders short, surplus
//!   collateral is sold to the providers at their quotes and the proceeds go to the pool's backstop, the layer that
//!   absorbs bad debt. The borrower only gets what is left after that.
//! - **Refuse, don't guess.** Stale prices, insufficient cover, issuer freezes and unsupported auctions are all
//!   refused. `check` returns the reason without sending a transaction.
//! - **Standby fees.** Anyone (typically the lending pool's operator) can stream a fee to a market's providers,
//!   shared by the capital able to settle. Capital under notice, and providers the issuer
//!   froze, earn nothing; while the vault or the pool is frozen the stream pauses.
//!
//! The vault has no owner, no upgrade path and no way to move capital other than those above.
//! Limits: one debt asset per vault; auctions with exactly one debt and one collateral asset; collateral must be a
//! Stellar Asset Contract; prices come from the pool's own oracle.
use soroban_sdk::{
    contract, contractclient, contracterror, contractimpl, contracttype, panic_with_error, symbol_short, token, vec,
    Address, Env, Map, Vec,
};

// ---------------------------------------------------------------- external contracts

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
    pub bid: Map<Address, i128>, // dTokens the filler takes on
    pub lot: Map<Address, i128>, // bTokens the filler receives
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

#[contracttype]
#[derive(Clone)]
pub struct ReserveConfig {
    pub index: u32,
    pub decimals: u32,
    pub c_factor: u32,
    pub l_factor: u32,
    pub util: u32,
    pub max_util: u32,
    pub r_base: u32,
    pub r_one: u32,
    pub r_two: u32,
    pub r_three: u32,
    pub reactivity: u32,
    pub supply_cap: i128,
    pub enabled: bool,
}

#[contracttype]
#[derive(Clone)]
pub struct ReserveData {
    pub d_rate: i128,
    pub b_rate: i128,
    pub ir_mod: i128,
    pub b_supply: i128,
    pub d_supply: i128,
    pub backstop_credit: i128,
    pub last_time: u64,
}

#[contracttype]
#[derive(Clone)]
pub struct Reserve {
    pub asset: Address,
    pub config: ReserveConfig,
    pub data: ReserveData,
    pub scalar: i128,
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

#[contractclient(name = "FactoryClient")]
pub trait Factory {
    fn is_pool(e: Env, pool_address: Address) -> bool;
}

/// A user's balances by reserve index: dTokens owed, bTokens held.
#[contracttype]
#[derive(Clone)]
pub struct Positions {
    pub collateral: Map<u32, i128>,
    pub liabilities: Map<u32, i128>,
    pub supply: Map<u32, i128>,
}

#[contractclient(name = "PoolClient")]
pub trait Pool {
    fn get_auction(e: Env, auction_type: u32, user: Address) -> AuctionData;
    fn get_config(e: Env) -> PoolConfig;
    fn get_reserve(e: Env, asset: Address) -> Reserve;
    fn get_positions(e: Env, address: Address) -> Positions;
    /// Credits tokens the pool holds beyond its books to the pool's backstop.
    fn gulp(e: Env, asset: Address) -> i128;
    fn submit_with_allowance(e: Env, from: Address, spender: Address, to: Address, requests: Vec<Request>) -> soroban_sdk::Val;
}

// ---------------------------------------------------------------- vault types

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum StandbyError {
    /// The auction does not meet the providers' quotes yet.
    TooEarly = 1,
    /// Eligible capital cannot cover the whole auction.
    NoCapacity = 2,
    BadAmount = 3,
    BadDiscount = 4,
    NoticeNotOver = 5,
    NothingPending = 6,
    NotProvider = 7,
    NoPrice = 8,
    NothingOwed = 9,
    /// The issuer froze the vault or the pool on this collateral.
    MarketPaused = 10,
    /// The oracle price is older than this vault accepts.
    StalePrice = 11,
    /// The fill paid a provider less than its quote.
    QuoteNotMet = 12,
    /// The pool was not deployed by the vault's Blend factory.
    UnknownPool = 13,
    /// The issuer has not authorized this provider on the collateral.
    NotApproved = 14,
    MarketFull = 15,
    /// The auction holds other assets than this market's.
    UnsupportedAuction = 16,
    NoAuction = 17,
    BadConfig = 18,
}

#[contracttype]
#[derive(Clone)]
pub struct Config {
    pub debt_asset: Address,
    pub factory: Address,
    pub notice: u32,        // ledgers between giving notice and withdrawing
    pub max_price_age: u64, // seconds
    pub min_commit: i128,
}

/// The market a commitment is bound to.
#[contracttype]
#[derive(Clone)]
pub struct MarketId {
    pub pool: Address,
    pub collateral: Address,
}

#[contracttype]
#[derive(Clone)]
pub struct Commitment {
    pub amount: i128,       // capital in the vault, including any amount under notice
    pub discount_bps: u32,  // the provider's current quote; lower discounts fill first
    pub pending: i128,      // under withdrawal notice: not standby, but still owed to auctions already open
    pub unlock: u32,        // ledger at which `pending` can be withdrawn
    pub noticed_at: u32,    // ledger notice was last given
    pub prior_bps: u32,     // the quote that still binds auctions opened before `quoted_at`
    pub quoted_at: u32,     // ledger the current quote was set
    pub filled: i128,       // total debt asset spent on fills
    pub seized: i128,       // total collateral received from fills
    pub fills: u32,
    pub fees: i128,         // standby fees earned and not yet claimed
    pub earning: bool,      // the issuer authorized this provider when fees were last shared out
}

/// Fee stream of a market. `rate` is debt-asset units per ledger, shared by the capital able to settle.
#[contracttype]
#[derive(Clone)]
pub struct Stream {
    pub rate: i128,
    pub end: u32,
    pub last: u32,  // ledger fees were last shared out
    pub open: bool, // neither the vault nor the pool was frozen then
}

#[contracttype]
#[derive(Clone)]
pub struct Coverage {
    pub committed: i128,
    pub available: i128,
    pub under_notice: i128,
    pub providers: u32,
}

/// Freeze-aware market status. `paused`: 0 open, 1 vault frozen, 2 pool frozen.
#[contracttype]
#[derive(Clone)]
pub struct Market {
    pub paused: u32,
    pub eligible: u32,  // providers with standby capital the issuer authorizes
    pub frozen: u32,    // providers with standby capital the issuer froze
    pub capacity: i128, // standby capital of eligible providers
    pub largest: i128,  // the largest eligible provider's standby capital
}

/// Whether one auction can be settled now. `code` 0 means yes; otherwise it is a `StandbyError`.
#[contracttype]
#[derive(Clone, Debug)]
pub struct Check {
    pub code: u32,
    pub offset: u32,    // ledgers since the auction opened
    pub settle_at: u32, // offset at which the quotes needed are met (0 if unknown)
    pub debt: i128,     // debt asset needed to settle now
    pub capacity: i128, // eligible capital bound to this auction
    pub providers: u32, // providers the settlement would use
}

#[contracttype]
enum Key {
    Config,
    Providers(MarketId),
    Commit(MarketId, Address),
    Stream(MarketId),
    Owed(Address, Address), // (borrower, collateral): refund that could not be delivered at fill time
}

pub const MAX_DISCOUNT_BPS: u32 = 1_000;
/// Blend v2 scales the lot from 0 to 100% over 200 ledgers, then the bid from 100% to 0 over the next 200.
pub const RAMP: u32 = 200;
/// Notice can never be shorter than a whole auction.
pub const MIN_NOTICE: u32 = 2 * RAMP + 1;
/// Blend itself refuses prices older than a day.
pub const MAX_PRICE_AGE: u64 = 24 * 60 * 60;
pub const MAX_PROVIDERS: u32 = 8;
const SCALAR_12: i128 = 1_000_000_000_000;

const FILL_LIQUIDATION: u32 = 6;
const REPAY: u32 = 5;
const WITHDRAW_COLLATERAL: u32 = 3;

// ---------------------------------------------------------------- storage

fn config(e: &Env) -> Config { e.storage().instance().get(&Key::Config).unwrap() }
fn bump(e: &Env) { e.storage().instance().extend_ttl(100_000, 500_000); }
fn put<V: soroban_sdk::IntoVal<Env, soroban_sdk::Val>>(e: &Env, k: &Key, v: &V) {
    e.storage().persistent().set(k, v);
    e.storage().persistent().extend_ttl(k, 100_000, 500_000);
}
fn load(e: &Env, m: &MarketId, p: &Address) -> Option<Commitment> {
    e.storage().persistent().get(&Key::Commit(m.clone(), p.clone()))
}
fn must_load(e: &Env, m: &MarketId, p: &Address) -> Commitment {
    load(e, m, p).unwrap_or_else(|| panic_with_error!(e, StandbyError::NotProvider))
}
fn store(e: &Env, m: &MarketId, p: &Address, c: &Commitment) { put(e, &Key::Commit(m.clone(), p.clone()), c) }
fn listed(e: &Env, m: &MarketId) -> Vec<Address> {
    e.storage().persistent().get(&Key::Providers(m.clone())).unwrap_or(vec![e])
}

/// Free the slot of a provider with no capital left. Its record (fees, history) stays.
fn delist(e: &Env, m: &MarketId, p: &Address) {
    let mut ps = listed(e, m);
    if let Some(i) = ps.first_index_of(p) { ps.remove(i); put(e, &Key::Providers(m.clone()), &ps); }
}

/// A market's fees shared out up to the current ledger, not yet stored.
struct Accrued {
    stream: Stream,
    book: Vec<(Address, Commitment)>, // every listed provider
}

/// Share the fees since the last ledger among the providers able to settle, by standby capital. A provider counts if the
/// issuer authorized it both last time and now, so one found frozen earns nothing since then. If nobody can settle
/// (all frozen, or the vault or pool is), the stream pauses and its end moves back.
fn accrue(e: &Env, m: &MarketId) -> Accrued {
    let now = e.ledger().sequence();
    let mut s: Stream = e.storage().persistent().get(&Key::Stream(m.clone()))
        .unwrap_or(Stream { rate: 0, end: now, last: now, open: true });
    let open = authorized(e, &m.collateral, &e.current_contract_address()) && authorized(e, &m.collateral, &m.pool);
    let mut raw: Vec<(Address, Commitment, bool)> = vec![e];
    let mut able = 0i128;
    for p in listed(e, m).iter() {
        let c = match load(e, m, &p) { Some(c) => c, None => continue };
        let ok = authorized(e, &m.collateral, &p);
        if ok && c.earning { able += c.amount - c.pending; }
        raw.push_back((p, c, ok));
    }
    let mut pay = 0i128;
    if s.last < s.end {
        if able > 0 && open && s.open { pay = s.rate * (now.min(s.end) - s.last) as i128; } else { s.end += now - s.last; }
    }
    let mut book: Vec<(Address, Commitment)> = vec![e];
    for (p, mut c, ok) in raw.iter() {
        if pay > 0 && ok && c.earning { c.fees += pay * (c.amount - c.pending) / able; }
        c.earning = ok;
        book.push_back((p, c));
    }
    s.last = now;
    s.open = open;
    Accrued { stream: s, book }
}

/// Share fees out and store the result. Runs before anything that changes a commitment or the stream.
fn settle_fees(e: &Env, m: &MarketId) -> Stream {
    let a = accrue(e, m);
    for (p, c) in a.book.iter() { store(e, m, &p, &c); }
    put(e, &Key::Stream(m.clone()), &a.stream);
    a.stream
}

// ---------------------------------------------------------------- planning a settlement

/// Capital this commitment owes to an auction that opened at `block`. Blend stamps an auction with the ledger after
/// the one it is created in, so notice given in ledger N does not release auctions with block <= N + 1.
fn bound(c: &Commitment, block: u32) -> i128 {
    if c.pending > 0 && block <= c.noticed_at + 1 { c.amount } else { c.amount - c.pending }
}

/// The quote that applies to an auction that opened at `block`: a worse quote never reaches back.
fn quote_for(c: &Commitment, block: u32) -> u32 {
    if block <= c.quoted_at + 1 { c.discount_bps.min(c.prior_bps) } else { c.discount_bps }
}

fn div_ceil(a: i128, b: i128) -> i128 { (a + b - 1) / b }

/// Share of the bid (0..=200) still due at `offset`.
fn bid_mod(offset: u32) -> i128 { if offset <= RAMP { 200 } else { 200 - (offset - RAMP).min(200) as i128 } }
/// Share of the lot (0..=200) paid out at `offset`.
fn lot_mod(offset: u32) -> i128 { offset.min(RAMP) as i128 }

/// Prices and rates needed to value one market.
struct Rates {
    debt_price: i128,
    coll_price: i128,
    debt_scale: i128,
    coll_scale: i128,
}

impl Rates {
    /// Least collateral that satisfies a quote of `bps` for `spent` debt, rounded in the provider's favour.
    fn owed(&self, spent: i128, bps: u32) -> i128 {
        div_ceil(
            spent * self.debt_price * 10_000 / self.debt_scale * self.coll_scale,
            self.coll_price * (10_000 - bps as i128),
        )
    }
}

fn rates(e: &Env, m: &MarketId, cfg: &Config) -> Result<Rates, StandbyError> {
    let oracle = OracleClient::new(e, &PoolClient::new(e, &m.pool).get_config().oracle);
    let read = |a: &Address| -> Result<i128, StandbyError> {
        let p = match oracle.try_lastprice(&Asset::Stellar(a.clone())) {
            Ok(Ok(Some(p))) if p.price > 0 => p,
            _ => return Err(StandbyError::NoPrice),
        };
        if p.timestamp + cfg.max_price_age < e.ledger().timestamp() { return Err(StandbyError::StalePrice); }
        Ok(p.price)
    };
    Ok(Rates {
        debt_price: read(&cfg.debt_asset)?,
        coll_price: read(&m.collateral)?,
        debt_scale: 10i128.pow(token::Client::new(e, &cfg.debt_asset).decimals()),
        coll_scale: 10i128.pow(token::Client::new(e, &m.collateral).decimals()),
    })
}

struct Share {
    provider: Address,
    percent: u32, // of what is left of the auction, as Blend counts it
    bps: u32,
    cost: i128,
}

struct Plan {
    check: Check,
    shares: Vec<(Address, u32, u32, i128)>,
    queue: Vec<(Address, u32, i128)>, // everyone able to settle: provider, quote, capital
    full: i128,                       // the auction's debt before any was written off
    rates: Option<Rates>,
}

/// Everything `execute` relies on, computed without changing state. `check` and `execute` share it, so what `check`
/// reports is what `execute` does.
fn plan(e: &Env, m: &MarketId, user: &Address) -> Plan {
    let cfg = config(e);
    let mut out = Plan {
        check: Check { code: 0, offset: 0, settle_at: 0, debt: 0, capacity: 0, providers: 0 },
        shares: vec![e],
        queue: vec![e],
        full: 0,
        rates: None,
    };
    macro_rules! refuse { ($err:expr) => {{ out.check.code = $err as u32; return out; }}; }

    if !is_blend_pool(e, &cfg, &m.pool) { refuse!(StandbyError::UnknownPool); }
    let pool = PoolClient::new(e, &m.pool);
    let auction = match pool.try_get_auction(&0, user) { Ok(Ok(a)) => a, _ => refuse!(StandbyError::NoAuction) };
    let (d_tokens, b_tokens) = match (auction.bid.get(cfg.debt_asset.clone()), auction.lot.get(m.collateral.clone())) {
        (Some(d), Some(b)) if auction.bid.len() == 1 && auction.lot.len() == 1 => (d, b),
        _ => refuse!(StandbyError::UnsupportedAuction),
    };
    let offset = e.ledger().sequence().saturating_sub(auction.block);
    let d_rate = pool.get_reserve(&cfg.debt_asset).data.d_rate;
    let b_rate = pool.get_reserve(&m.collateral).data.b_rate;
    // Underlying debt due for `d` dTokens of the base auction, rounded up like Blend.
    let cost = |d: i128, at: u32| div_ceil(div_ceil(d * bid_mod(at), 200) * d_rate, SCALAR_12);
    out.check.offset = offset;
    out.check.debt = cost(d_tokens, offset);
    out.full = cost(d_tokens, 0);

    let me = e.current_contract_address();
    if !authorized(e, &m.collateral, &me) || !authorized(e, &m.collateral, &m.pool) {
        refuse!(StandbyError::MarketPaused);
    }
    let r = match rates(e, m, &cfg) { Ok(r) => r, Err(err) => refuse!(err) };

    // Queue: providers the issuer authorizes, cheapest first; on a tie the earlier commitment goes first.
    let mut queue: Vec<(Address, u32, i128)> = vec![e];
    for p in listed(e, m).iter() {
        let c = match load(e, m, &p) { Some(c) => c, None => continue };
        let have = bound(&c, auction.block);
        if have <= 0 || !authorized(e, &m.collateral, &p) { continue; }
        out.check.capacity += have;
        let bps = quote_for(&c, auction.block);
        let mut i = 0;
        while i < queue.len() && queue.get_unchecked(i).1 <= bps { i += 1; }
        queue.insert(i, (p, bps, have));
    }

    // Each provider takes the largest whole percent of what is left that its capital pays for.
    let mut left = d_tokens;
    let mut worst = 0u32;
    for (p, bps, have) in queue.iter() {
        if left <= 0 { break; }
        let all = cost(left, offset);
        let mut pct: i128 = if have >= all { 100 } else { have * 100 / all };
        while pct > 0 && cost(div_ceil(left * pct, 100), offset) > have { pct -= 1; }
        if pct == 0 { continue; }
        let taken = div_ceil(left * pct, 100);
        out.shares.push_back((p, pct as u32, bps, cost(taken, offset)));
        worst = worst.max(bps);
        left -= taken;
    }
    out.check.providers = out.shares.len();
    if left > 0 { refuse!(StandbyError::NoCapacity); }

    // The first offset at which the auction pays the worst quote used. The value of lot against bid only improves with
    // time, so a binary search finds it. A 0.01% margin absorbs per-share rounding.
    let met = |at: u32| {
        let lot = b_tokens * lot_mod(at) / 200 * b_rate / SCALAR_12;
        let need = r.owed(cost(d_tokens, at), worst);
        lot > 0 && lot >= need + need / 10_000
    };
    let (mut lo, mut hi) = (0u32, 2 * RAMP);
    while lo < hi {
        let mid = (lo + hi) / 2;
        if met(mid) { hi = mid; } else { lo = mid + 1; }
    }
    out.check.settle_at = lo;
    if !met(offset) { refuse!(StandbyError::TooEarly); }
    // At the very end of an auction Blend asks for no debt at all; there is nothing for Standby to pay.
    if out.check.debt == 0 { refuse!(StandbyError::NoAuction); }
    out.queue = queue;
    out.rates = Some(r);
    out
}

/// The borrower's debt and collateral in this market, in underlying units. `None` if they also hold other collateral,
/// which this vault cannot value.
fn position(e: &Env, m: &MarketId, debt_asset: &Address, user: &Address) -> Option<(i128, i128)> {
    let pool = PoolClient::new(e, &m.pool);
    let (d, b) = (pool.get_reserve(debt_asset), pool.get_reserve(&m.collateral));
    let p = pool.get_positions(user);
    let coll = p.collateral.get(b.config.index).unwrap_or(0);
    if p.collateral.len() > (coll > 0) as u32 { return None; }
    Some((div_ceil(p.liabilities.get(d.config.index).unwrap_or(0) * d.data.d_rate, SCALAR_12), coll * b.data.b_rate / SCALAR_12))
}

/// Is `id` authorized to hold `token`, per its Stellar Asset Contract? If the read fails (no trustline, or a
/// token that is not a SAC) the answer is no, so a fill never routes collateral to someone who can't receive it.
fn authorized(e: &Env, token: &Address, id: &Address) -> bool {
    matches!(SacClient::new(e, token).try_authorized(id), Ok(Ok(true)))
}

fn is_blend_pool(e: &Env, cfg: &Config, pool: &Address) -> bool {
    matches!(FactoryClient::new(e, &cfg.factory).try_is_pool(pool), Ok(Ok(true)))
}

/// Cover `short` debt from `surplus` collateral: sell it to the providers at their quotes, cheapest first, and pay the
/// proceeds to the pool. If their capital runs out, the rest is paid in collateral at the oracle price. `gulp` credits
/// both to the pool's backstop, which took on the written-off debt. Returns the collateral used.
fn make_whole(
    e: &Env, m: &MarketId, user: &Address, debt_asset: &Address, queue: &Vec<(Address, u32, i128)>, r: &Rates, short: i128, surplus: i128,
) -> i128 {
    let me = e.current_contract_address();
    let (debt, coll) = (token::Client::new(e, debt_asset), token::Client::new(e, &m.collateral));
    let mut left = short;
    let mut unsold = surplus;
    let mut cash = 0i128;
    for (p, bps, have) in queue.iter() {
        if left <= 0 || unsold <= 0 { break; }
        let mut c = must_load(e, m, &p);
        // `have` was measured before the fill; the commitment has since paid for its share.
        let spare = have.min(c.amount);
        let afford = unsold * r.coll_price * (10_000 - bps as i128) / 10_000 * r.debt_scale / (r.coll_scale * r.debt_price);
        let mut pay = left.min(spare).min(afford);
        while pay > 0 && r.owed(pay, bps) > unsold { pay -= 1; }
        if pay <= 0 { continue; }
        let get = r.owed(pay, bps);
        coll.transfer(&me, &p, &get);
        c.amount -= pay;
        c.pending = c.pending.min(c.amount);
        c.filled += pay;
        c.seized += get;
        store(e, m, &p, &c);
        if c.amount == 0 { delist(e, m, &p); }
        e.events().publish((symbol_short!("sb_extra"), user.clone(), p), (pay, get, bps));
        unsold -= get;
        left -= pay;
        cash += pay;
    }
    let kind = unsold.min(r.owed(left.max(0), 0));
    let pool = PoolClient::new(e, &m.pool);
    // If the pool is not accepting it right now, the tokens wait in the pool and any later `gulp` credits them.
    if cash > 0 { debt.transfer(&me, &m.pool, &cash); let _ = pool.try_gulp(debt_asset); }
    if kind > 0 { coll.transfer(&me, &m.pool, &kind); let _ = pool.try_gulp(&m.collateral); }
    e.events().publish((symbol_short!("sb_whole"), user.clone()), (cash, kind));
    surplus - unsold + kind
}

// ---------------------------------------------------------------- contract

#[contract]
pub struct StandbyVault;

#[contractimpl]
impl StandbyVault {
    pub fn __constructor(e: Env, debt_asset: Address, factory: Address, notice: u32, max_price_age: u64, min_commit: i128) {
        if notice < MIN_NOTICE || max_price_age == 0 || max_price_age > MAX_PRICE_AGE || min_commit <= 0 {
            panic_with_error!(&e, StandbyError::BadConfig);
        }
        e.storage().instance().set(&Key::Config, &Config { debt_asset, factory, notice, max_price_age, min_commit });
    }

    // ---- providers

    /// Commit capital to one market at a discount. Adding capital re-prices the whole commitment. A higher
    /// discount only applies to auctions that open later.
    pub fn commit(e: Env, provider: Address, pool: Address, collateral: Address, amount: i128, discount_bps: u32) -> Commitment {
        provider.require_auth();
        let cfg = config(&e);
        if discount_bps > MAX_DISCOUNT_BPS { panic_with_error!(&e, StandbyError::BadDiscount); }
        if amount < cfg.min_commit { panic_with_error!(&e, StandbyError::BadAmount); }
        if !is_blend_pool(&e, &cfg, &pool) { panic_with_error!(&e, StandbyError::UnknownPool); }
        if !authorized(&e, &collateral, &provider) { panic_with_error!(&e, StandbyError::NotApproved); }
        let m = MarketId { pool, collateral };
        let now = e.ledger().sequence();
        settle_fees(&e, &m);

        let mut ps = listed(&e, &m);
        if !ps.contains(&provider) {
            if ps.len() >= MAX_PROVIDERS { panic_with_error!(&e, StandbyError::MarketFull); }
            ps.push_back(provider.clone());
        }
        put(&e, &Key::Providers(m.clone()), &ps);

        let mut c = load(&e, &m, &provider).unwrap_or(Commitment {
            amount: 0, discount_bps, pending: 0, unlock: 0, noticed_at: 0, prior_bps: discount_bps, quoted_at: now,
            filled: 0, seized: 0, fills: 0, fees: 0, earning: true,
        });
        token::Client::new(&e, &cfg.debt_asset).transfer(&provider, &e.current_contract_address(), &amount);
        if discount_bps != c.discount_bps {
            // While an older quote may still bind an open auction, keep the better of the two.
            let recent = now <= c.quoted_at + MIN_NOTICE + 1;
            c.prior_bps = if recent { c.prior_bps.min(c.discount_bps) } else { c.discount_bps };
            c.discount_bps = discount_bps;
            c.quoted_at = now;
        }
        c.amount += amount;
        c.earning = true; // authorized, checked above
        store(&e, &m, &provider, &c);
        bump(&e);
        e.events().publish((symbol_short!("sb_commit"), provider, m.pool, m.collateral), (amount, discount_bps));
        c
    }

    /// Start the notice period for `amount`. It stops counting as standby (and earning fees) at once, but still covers
    /// auctions that are already open. Giving notice again restarts the clock for everything under notice.
    pub fn request_withdraw(e: Env, provider: Address, pool: Address, collateral: Address, amount: i128) -> Commitment {
        provider.require_auth();
        let m = MarketId { pool, collateral };
        settle_fees(&e, &m);
        let mut c = must_load(&e, &m, &provider);
        if amount <= 0 || amount > c.amount - c.pending { panic_with_error!(&e, StandbyError::BadAmount); }
        let now = e.ledger().sequence();
        let notice = config(&e).notice;
        c.pending += amount;
        c.noticed_at = now;
        c.unlock = now + notice;
        store(&e, &m, &provider, &c);
        e.events().publish((symbol_short!("sb_notice"), provider, m.pool, m.collateral), (amount, c.unlock));
        c
    }

    pub fn withdraw(e: Env, provider: Address, pool: Address, collateral: Address) -> i128 {
        provider.require_auth();
        let m = MarketId { pool, collateral };
        settle_fees(&e, &m);
        let mut c = must_load(&e, &m, &provider);
        if c.pending == 0 { panic_with_error!(&e, StandbyError::NothingPending); }
        if e.ledger().sequence() < c.unlock { panic_with_error!(&e, StandbyError::NoticeNotOver); }
        let out = c.pending;
        c.amount -= out;
        c.pending = 0;
        store(&e, &m, &provider, &c);
        if c.amount == 0 { delist(&e, &m, &provider); }
        token::Client::new(&e, &config(&e).debt_asset).transfer(&e.current_contract_address(), &provider, &out);
        e.events().publish((symbol_short!("sb_out"), provider, m.pool, m.collateral), out);
        out
    }

    // ---- standby fees

    /// Stream `amount` to the market's providers over `ledgers`. Whole units per ledger are charged, so slightly less than
    /// `amount` may be taken. Topping up a running stream may not lower its rate. Returns the amount taken.
    pub fn fund_fees(e: Env, from: Address, pool: Address, collateral: Address, amount: i128, ledgers: u32) -> i128 {
        from.require_auth();
        let cfg = config(&e);
        if amount <= 0 || ledgers == 0 { panic_with_error!(&e, StandbyError::BadAmount); }
        if !is_blend_pool(&e, &cfg, &pool) { panic_with_error!(&e, StandbyError::UnknownPool); }
        let m = MarketId { pool, collateral };
        let mut s = settle_fees(&e, &m);
        let now = e.ledger().sequence();
        let live = s.end > now;
        let left = if live { s.rate * (s.end - now) as i128 } else { 0 };
        let rate = (left + amount) / ledgers as i128;
        if rate == 0 || (live && rate < s.rate) { panic_with_error!(&e, StandbyError::BadAmount); }
        let taken = rate * ledgers as i128 - left;
        if taken <= 0 { panic_with_error!(&e, StandbyError::BadAmount); }
        s.rate = rate;
        s.end = now + ledgers;
        put(&e, &Key::Stream(m.clone()), &s);
        token::Client::new(&e, &cfg.debt_asset).transfer(&from, &e.current_contract_address(), &taken);
        bump(&e);
        e.events().publish((symbol_short!("sb_fund"), from, m.pool, m.collateral), (taken, ledgers));
        taken
    }

    pub fn claim_fees(e: Env, provider: Address, pool: Address, collateral: Address) -> i128 {
        provider.require_auth();
        let m = MarketId { pool, collateral };
        settle_fees(&e, &m);
        let mut c = must_load(&e, &m, &provider);
        let out = c.fees;
        if out == 0 { panic_with_error!(&e, StandbyError::NothingOwed); }
        c.fees = 0;
        store(&e, &m, &provider, &c);
        token::Client::new(&e, &config(&e).debt_asset).transfer(&e.current_contract_address(), &provider, &out);
        e.events().publish((symbol_short!("sb_fees"), provider, m.pool, m.collateral), out);
        out
    }

    /// Share fees out now. Anyone may call it, and should right after a freeze: a provider found frozen earns nothing
    /// for the time since the last call.
    pub fn sync(e: Env, pool: Address, collateral: Address) -> Stream { settle_fees(&e, &MarketId { pool, collateral }) }

    // ---- settlement

    /// Can `user`'s liquidation be settled now, and if not, why?
    pub fn check(e: Env, pool: Address, user: Address, collateral: Address) -> Check {
        plan(&e, &MarketId { pool, collateral }, &user).check
    }

    /// Settle `user`'s liquidation from the market's capital. Anyone may call it. Returns the providers used.
    pub fn execute(e: Env, pool: Address, user: Address, collateral: Address) -> Vec<Address> {
        let m = MarketId { pool, collateral };
        let p = plan(&e, &m, &user);
        let r = match p.rates {
            Some(r) => r,
            None => soroban_sdk::panic_with_error!(&e, soroban_sdk::Error::from_contract_error(p.check.code)),
        };
        let me = e.current_contract_address();
        let debt_asset = config(&e).debt_asset;
        let debt = token::Client::new(&e, &debt_asset);
        let coll = token::Client::new(&e, &m.collateral);
        let blend = PoolClient::new(&e, &m.pool);
        let mut filled: Vec<Address> = vec![&e];
        let mut surplus = 0i128;
        let mut repaid = 0i128;
        settle_fees(&e, &m);
        // Only a late auction writes debt off; then see what the borrower owes and holds before the fill.
        let before = if p.full > p.check.debt { position(&e, &m, &debt_asset, &user) } else { None };
        let mut seized = 0i128;

        for (provider, percent, bps, cost) in p.shares.iter() {
            let s = Share { provider, percent, bps, cost };
            let mut c = must_load(&e, &m, &s.provider);
            // 1. Fill this share, repay it from this provider's capital, withdraw its collateral to the vault. The pool may
            //    pull what the share costs and no more (a few units of slack for rounding).
            let cap = (s.cost + 10).min(c.amount);
            let debt_before = debt.balance(&me);
            let coll_before = coll.balance(&me);
            debt.approve(&me, &m.pool, &cap, &(e.ledger().sequence() + 1));
            blend.submit_with_allowance(&me, &me, &me, &vec![
                &e,
                Request { request_type: FILL_LIQUIDATION, address: user.clone(), amount: s.percent as i128 },
                Request { request_type: REPAY, address: debt_asset.clone(), amount: cap },
                Request { request_type: WITHDRAW_COLLATERAL, address: m.collateral.clone(), amount: i128::MAX },
            ]);
            debt.approve(&me, &m.pool, &0, &e.ledger().sequence());
            let spent = debt_before - debt.balance(&me);
            let lot = coll.balance(&me) - coll_before;

            // 2. The provider gets exactly its quote. Measured from balances, whatever the pool reported.
            let owed = r.owed(spent, s.bps);
            if spent <= 0 || spent > cap || lot < owed { panic_with_error!(&e, StandbyError::QuoteNotMet); }
            coll.transfer(&me, &s.provider, &owed);
            surplus += lot - owed;
            repaid += spent;
            seized += lot;

            c.amount -= spent;
            c.pending = c.pending.min(c.amount); // standby capital is spent before capital under notice
            c.filled += spent;
            c.seized += owed;
            c.fills += 1;
            store(&e, &m, &s.provider, &c);
            if c.amount == 0 { delist(&e, &m, &s.provider); }
            e.events().publish((symbol_short!("sb_fill"), user.clone(), s.provider.clone()), (spent, owed, s.percent, s.bps));
            filled.push_back(s.provider);
        }

        // 3. Lenders before the borrower. If the auction wrote debt off and what the borrower still holds does not cover what
        //    is still owed, the surplus makes up the difference.
        if let Some((owes, holds)) = before {
            let covered = (holds - seized).max(0) * r.coll_price * r.debt_scale / (r.coll_scale * r.debt_price);
            let short = (owes - repaid - covered).min(p.full - repaid);
            if short > 0 && surplus > 0 { surplus -= make_whole(&e, &m, &user, &debt_asset, &p.queue, &r, short, surplus); }
        }

        // 4. The rest goes back to the borrower. If they cannot receive it right now (for example the issuer
        //    froze their trustline), it is held for them and `claim_refund` delivers it later.
        if surplus > 0 {
            if !matches!(coll.try_transfer(&me, &user, &surplus), Ok(Ok(_))) {
                let k = Key::Owed(user.clone(), m.collateral.clone());
                let prev: i128 = e.storage().persistent().get(&k).unwrap_or(0);
                put(&e, &k, &(prev + surplus));
            }
            e.events().publish((symbol_short!("sb_refund"), user), surplus);
        }
        bump(&e);
        filled
    }

    /// Anyone can push a held refund to the borrower once they can receive it again.
    pub fn claim_refund(e: Env, user: Address, collateral: Address) -> i128 {
        let k = Key::Owed(user.clone(), collateral.clone());
        let amt: i128 = e.storage().persistent().get(&k).unwrap_or(0);
        if amt == 0 { panic_with_error!(&e, StandbyError::NothingOwed); }
        e.storage().persistent().remove(&k);
        token::Client::new(&e, &collateral).transfer(&e.current_contract_address(), &user, &amt);
        amt
    }

    // ---- views

    pub fn config(e: Env) -> Config { config(&e) }

    pub fn providers(e: Env, pool: Address, collateral: Address) -> Vec<Address> { listed(&e, &MarketId { pool, collateral }) }

    /// A provider's commitment, with fees credited up to this ledger.
    pub fn get_commitment(e: Env, provider: Address, pool: Address, collateral: Address) -> Option<Commitment> {
        let m = MarketId { pool, collateral };
        accrue(&e, &m).book.iter().find(|(p, _)| *p == provider).map(|(_, c)| c).or_else(|| load(&e, &m, &provider))
    }

    pub fn fee_stream(e: Env, pool: Address, collateral: Address) -> Stream { accrue(&e, &MarketId { pool, collateral }).stream }

    pub fn coverage(e: Env, pool: Address, collateral: Address) -> Coverage {
        let m = MarketId { pool, collateral };
        let mut cov = Coverage { committed: 0, available: 0, under_notice: 0, providers: 0 };
        for p in listed(&e, &m).iter() {
            if let Some(c) = load(&e, &m, &p) {
                cov.committed += c.amount;
                cov.under_notice += c.pending;
                cov.available += c.amount - c.pending;
                if c.amount - c.pending > 0 { cov.providers += 1; }
            }
        }
        cov
    }

    pub fn market(e: Env, pool: Address, collateral: Address) -> Market {
        let paused = if !authorized(&e, &collateral, &e.current_contract_address()) { 1 }
            else if !authorized(&e, &collateral, &pool) { 2 } else { 0 };
        let m = MarketId { pool, collateral };
        let mut out = Market { paused, eligible: 0, frozen: 0, capacity: 0, largest: 0 };
        for p in listed(&e, &m).iter() {
            let c = match load(&e, &m, &p) { Some(c) => c, None => continue };
            let have = c.amount - c.pending;
            if have <= 0 { continue; }
            if !authorized(&e, &m.collateral, &p) { out.frozen += 1; continue; }
            out.eligible += 1;
            out.capacity += have;
            out.largest = out.largest.max(have);
        }
        out
    }

    /// Collateral a provider receives for `spent` debt at `discount_bps`, at the pool oracle's prices.
    pub fn quote(e: Env, pool: Address, collateral: Address, spent: i128, discount_bps: u32) -> i128 {
        if discount_bps > MAX_DISCOUNT_BPS { panic_with_error!(&e, StandbyError::BadDiscount); }
        match rates(&e, &MarketId { pool, collateral }, &config(&e)) {
            Ok(r) => r.owed(spent, discount_bps),
            Err(err) => panic_with_error!(&e, err),
        }
    }

    /// Refund collateral held for `user` because it could not be delivered at fill time.
    pub fn owed(e: Env, user: Address, collateral: Address) -> i128 {
        e.storage().persistent().get(&Key::Owed(user, collateral)).unwrap_or(0)
    }
}
