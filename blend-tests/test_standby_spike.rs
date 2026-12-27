#![cfg(test)]
//! Standby day-1 spike: liquidating auth-required (restricted) collateral on an unmodified Blend v2 pool.
//!
//! tBENJI is a test stand-in for a restricted tokenized fund: a Stellar asset with AUTH_REQUIRED + AUTH_REVOCABLE.

use pool::{PoolClient, Request, RequestType};
use sep_40_oracle::testutils::Asset;
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, IssuerFlags},
    token::{StellarAssetClient, TokenClient},
    vec as svec, Address, Env, Symbol, Vec as SVec,
};
use test_suites::{
    create_fixture_with_data,
    pool::default_reserve_metadata,
    test_fixture::{TestFixture, TokenIndex, SCALAR_7},
};

const STABLE_UNIT: i128 = 1_000_000; // STABLE has 6 decimals

struct Ctx<'a> {
    fixture: TestFixture<'a>,
    pool: Address,
    tbenji: Address,
    stable: Address,
    ivy: Address,
}

impl<'a> Ctx<'a> {
    fn env(&self) -> &Env {
        &self.fixture.env
    }
    fn pool(&self) -> PoolClient<'a> {
        PoolClient::new(&self.fixture.env, &self.pool)
    }
    fn sac(&self) -> StellarAssetClient<'a> {
        StellarAssetClient::new(&self.fixture.env, &self.tbenji)
    }
    fn tbenji_bal(&self, who: &Address) -> i128 {
        TokenClient::new(&self.fixture.env, &self.tbenji).balance(who)
    }
    fn fund_stable(&self, who: &Address, amount: i128) {
        self.fixture.tokens[TokenIndex::STABLE].mint(who, &amount);
    }
}

fn req(request_type: RequestType, address: &Address, amount: i128) -> Request {
    Request {
        request_type: request_type as u32,
        address: address.clone(),
        amount,
    }
}

/// Pool with a restricted tBENJI reserve. If `authorize_pool` is false, the pool contract is not
/// authorized on tBENJI and Ivy's collateral supply is attempted (and returned as Err).
fn setup<'a>(authorize_pool: bool) -> (Ctx<'a>, bool) {
    // BLEND_WASM=1 runs Blend's compiled contracts instead of its Rust source.
    let fixture = create_fixture_with_data(std::env::var("BLEND_WASM").is_ok());
    let e = fixture.env.clone();
    let bombadil = fixture.bombadil.clone();
    let frodo = fixture.users[0].clone();

    // --- restricted test asset
    let sac = e.register_stellar_asset_contract_v2(bombadil.clone());
    sac.issuer().set_flag(IssuerFlags::RequiredFlag);
    sac.issuer().set_flag(IssuerFlags::RevocableFlag);
    let tbenji = sac.address();

    // --- oracle: re-register all assets incl. tBENJI at NAV 1.00
    let t = &fixture.tokens;
    fixture.oracle.set_data(
        &bombadil,
        &Asset::Other(Symbol::new(&e, "USD")),
        &svec![
            &e,
            Asset::Stellar(t[TokenIndex::WETH].address.clone()),
            Asset::Stellar(t[TokenIndex::USDC].address.clone()),
            Asset::Stellar(t[TokenIndex::XLM].address.clone()),
            Asset::Stellar(t[TokenIndex::STABLE].address.clone()),
            Asset::Stellar(tbenji.clone()),
        ],
        &7,
        &300,
    );
    fixture.oracle.set_price_stable(&svec![
        &e,
        2000_0000000,
        1_0000000,
        0_1000000,
        1_0000000,
        1_0000000
    ]);

    // --- add tBENJI as a collateral reserve to the existing pool
    let pool_addr = fixture.pools[0].pool.address.clone();
    let pool = PoolClient::new(&e, &pool_addr);
    let mut cfg = default_reserve_metadata();
    cfg.c_factor = 0_900_0000;
    cfg.l_factor = 0_900_0000;
    cfg.supply_cap = i128::MAX;
    pool.queue_set_reserve(&tbenji, &cfg);
    // active pools enforce a 1-week timelock on new reserves (status != 6 "setup")
    fixture.jump(7 * 24 * 60 * 60 + 1);
    pool.set_reserve(&tbenji);

    // --- more STABLE liquidity so Ivy can borrow
    pool.submit(
        &frodo,
        &frodo,
        &frodo,
        &svec![&e, req(RequestType::Supply, &t[TokenIndex::STABLE].address, 50_000 * STABLE_UNIT)],
    );

    // --- Ivy holds 10,000 tBENJI (she is KYC'd, so the issuer authorizes her)
    let ivy = Address::generate(&e);
    let sac_client = StellarAssetClient::new(&e, &tbenji);
    sac_client.set_authorized(&ivy, &true);
    sac_client.mint(&ivy, &(10_000 * SCALAR_7));

    if authorize_pool {
        sac_client.set_authorized(&pool_addr, &true);
    }

    let stable = t[TokenIndex::STABLE].address.clone();
    let supply = pool.try_submit(
        &ivy,
        &ivy,
        &ivy,
        &svec![
            &e,
            req(RequestType::SupplyCollateral, &tbenji, 10_000 * SCALAR_7),
            req(RequestType::Borrow, &stable, 8_000 * STABLE_UNIT),
        ],
    );
    let supplied = matches!(supply, Ok(Ok(_)));

    (
        Ctx {
            fixture,
            pool: pool_addr,
            tbenji,
            stable,
            ivy,
        },
        supplied,
    )
}

/// NAV markdown 1.00 -> 0.85, then open a liquidation on Ivy at the first percent Blend accepts.
fn markdown_and_open_auction(ctx: &Ctx) -> u32 {
    markdown_to(ctx, 0_8500000)
}

fn markdown_to(ctx: &Ctx, nav: i128) -> u32 {
    let e = ctx.env();
    ctx.fixture.oracle.set_price_stable(&svec![
        e,
        2000_0000000,
        1_0000000,
        0_1000000,
        1_0000000,
        nav
    ]);
    for pct in 1..=100u32 {
        let r = ctx.pool().try_new_auction(
            &0,
            &ctx.ivy,
            &svec![e, ctx.stable.clone()],
            &svec![e, ctx.tbenji.clone()],
            &pct,
        );
        if matches!(r, Ok(Ok(_))) {
            return pct;
        }
    }
    panic!("no liquidation percent accepted");
}

/// Move the auction forward N ledgers (5s each).
fn advance_ledgers(ctx: &Ctx, n: u64) {
    ctx.fixture.jump_with_sequence(n * 5);
}

fn atomic_fill(ctx: &Ctx) -> SVec<Request> {
    svec![
        ctx.env(),
        req(RequestType::FillUserLiquidationAuction, &ctx.ivy, 100),
        // generous amounts: verify below whether Blend clamps them to the position
        req(RequestType::Repay, &ctx.stable, 20_000 * STABLE_UNIT),
        req(RequestType::WithdrawCollateral, &ctx.tbenji, 20_000 * SCALAR_7),
    ]
}

// ---------------------------------------------------------------------------------------------

#[test]
fn spike_0_pool_contract_must_be_authorized_to_hold_restricted_collateral() {
    let (_ctx, supplied) = setup(false);
    assert!(!supplied, "supplying tBENJI should fail when the pool is not authorized");

    let (_ctx, supplied) = setup(true);
    assert!(supplied, "supplying tBENJI should work once the pool is authorized");
}

#[test]
fn spike_1_vulture_atomic_reverts_but_authorized_filler_clears_in_one_tx() {
    let (ctx, supplied) = setup(true);
    assert!(supplied);
    let pct = markdown_and_open_auction(&ctx);
    println!("liquidation percent accepted by Blend: {pct}");
    advance_ledgers(&ctx, 150);

    // Vulture: has STABLE, NOT authorized on tBENJI.
    let vulture = Address::generate(ctx.env());
    ctx.fund_stable(&vulture, 50_000 * STABLE_UNIT);
    let r = ctx.pool().try_submit(&vulture, &vulture, &vulture, &atomic_fill(&ctx));
    println!("vulture atomic fill result: {:?}", r.as_ref().err());
    assert!(r.is_err(), "unauthorized filler's atomic fill+withdraw must revert");

    // The auction is untouched by the revert. Standby: authorized by the issuer.
    let standby = Address::generate(ctx.env());
    ctx.sac().set_authorized(&standby, &true);
    ctx.fund_stable(&standby, 50_000 * STABLE_UNIT);
    let stable = TokenClient::new(ctx.env(), &ctx.stable);
    let stable_before = stable.balance(&standby);

    let positions = ctx.pool().submit(&standby, &standby, &standby, &atomic_fill(&ctx));

    let paid = stable_before - stable.balance(&standby);
    let got = ctx.tbenji_bal(&standby);
    println!(
        "standby paid {} STABLE, received {} tBENJI (NAV-marked value {} USD)",
        paid as f64 / STABLE_UNIT as f64,
        got as f64 / SCALAR_7 as f64,
        got as f64 / SCALAR_7 as f64 * 0.85
    );
    assert!(got > 0, "standby should hold real tBENJI after one tx");
    assert!(paid > 0 && paid < 20_000 * STABLE_UNIT, "repay should be clamped to the actual debt");
    assert!(positions.collateral.is_empty() && positions.liabilities.is_empty(), "standby left with no pool position");
    // a 15% markdown is too deep for a partial liquidation: Blend forces a full one (pct > 95)
    assert!(pct > 95);
    assert!(ctx.pool().get_positions(&ctx.ivy).liabilities.is_empty(), "full liquidation clears Ivy's debt");
}

#[test]
fn spike_2_vulture_that_only_fills_is_stuck() {
    let (ctx, supplied) = setup(true);
    assert!(supplied);
    markdown_and_open_auction(&ctx);
    advance_ledgers(&ctx, 150);

    let vulture = Address::generate(ctx.env());
    ctx.fund_stable(&vulture, 50_000 * STABLE_UNIT);
    ctx.pool().submit(
        &vulture,
        &vulture,
        &vulture,
        &svec![
            ctx.env(),
            req(RequestType::FillUserLiquidationAuction, &ctx.ivy, 100),
            req(RequestType::Repay, &ctx.stable, 20_000 * STABLE_UNIT),
        ],
    );
    let pos = ctx.pool().get_positions(&vulture);
    assert!(pos.collateral.len() == 1, "vulture now holds tBENJI collateral inside the pool");

    let r = ctx.pool().try_submit(
        &vulture,
        &vulture,
        &vulture,
        &svec![ctx.env(), req(RequestType::WithdrawCollateral, &ctx.tbenji, 20_000 * SCALAR_7)],
    );
    assert!(r.is_err(), "vulture cannot withdraw restricted collateral: stuck");

    // It is purely the issuer's authorization gate: once authorized, the same withdraw works.
    ctx.sac().set_authorized(&vulture, &true);
    ctx.pool().submit(
        &vulture,
        &vulture,
        &vulture,
        &svec![ctx.env(), req(RequestType::WithdrawCollateral, &ctx.tbenji, 20_000 * SCALAR_7)],
    );
    assert!(ctx.tbenji_bal(&vulture) > 0);
}

#[test]
fn spike_3_unauthorized_filler_can_route_collateral_to_authorized_provider() {
    let (ctx, supplied) = setup(true);
    assert!(supplied);
    markdown_and_open_auction(&ctx);
    advance_ledgers(&ctx, 150);

    // The filler is NOT authorized; only the recipient `to` is.
    let filler = Address::generate(ctx.env());
    let provider = Address::generate(ctx.env());
    ctx.sac().set_authorized(&provider, &true);
    ctx.fund_stable(&filler, 50_000 * STABLE_UNIT);

    ctx.pool().submit(&filler, &filler, &provider, &atomic_fill(&ctx));
    assert_eq!(ctx.tbenji_bal(&filler), 0);
    assert!(ctx.tbenji_bal(&provider) > 0, "seized shares land directly with the approved provider");
}

// --- a minimal StandbyVault contract, exercised with REAL (non-mocked) auth ---------------------

#[contract]
pub struct StandbyVault;

#[contractimpl]
impl StandbyVault {
    /// Keeper-callable, no auth needed from the caller. The vault approves the pool for its
    /// USDC/STABLE and uses submit_with_allowance, so the pool pulls funds via transfer_from
    /// (pool = spender) and no sub-invocation auth from the vault is required.
    pub fn execute(
        e: Env,
        pool: Address,
        user: Address,
        debt_asset: Address,
        collateral: Address,
        max_repay: i128,
        to: Address,
    ) {
        let me = e.current_contract_address();
        let expiration = e.ledger().sequence() + 10;
        TokenClient::new(&e, &debt_asset).approve(&me, &pool, &max_repay, &expiration);
        let reqs = svec![
            &e,
            req(RequestType::FillUserLiquidationAuction, &user, 100),
            req(RequestType::Repay, &debt_asset, max_repay),
            req(RequestType::WithdrawCollateral, &collateral, i128::MAX),
        ];
        PoolClient::new(&e, &pool).submit_with_allowance(&me, &me, &to, &reqs);
    }
}

#[test]
fn spike_4_vault_contract_fills_with_real_auth() {
    let (ctx, supplied) = setup(true);
    assert!(supplied);
    markdown_and_open_auction(&ctx);
    advance_ledgers(&ctx, 150);

    let e = ctx.env();
    let vault = e.register(StandbyVault, ());
    let provider = Address::generate(e);
    ctx.sac().set_authorized(&provider, &true);
    ctx.fund_stable(&vault, 50_000 * STABLE_UNIT);

    // From here on, no mocked auths: every require_auth must be satisfied for real.
    e.set_auths(&[]);

    let client = StandbyVaultClient::new(e, &vault);
    client.execute(&ctx.pool, &ctx.ivy, &ctx.stable, &ctx.tbenji, &(20_000 * STABLE_UNIT), &provider);
    let got = ctx.tbenji_bal(&provider);
    println!("vault (real auth) routed {} tBENJI to provider", got as f64 / SCALAR_7 as f64);
    assert!(got > 0);
    assert!(TokenClient::new(e, &ctx.stable).balance(&vault) < 50_000 * STABLE_UNIT);
}

/// Standby's P&L depends on WHEN it fills the Dutch auction. Sweep ledger offsets for a deep and
/// a mild NAV markdown and print paid vs received (valued at the marked NAV).
#[test]
fn spike_5_fill_timing_sweep() {
    for (nav, label) in [(0_8500000i128, "deep 15% markdown"), (0_9300000i128, "mild 7% markdown")] {
        for offset in [50u64, 100, 150, 200, 250, 300] {
            let (ctx, supplied) = setup(true);
            assert!(supplied);
            let pct = markdown_to(&ctx, nav);
            advance_ledgers(&ctx, offset);
            let standby = Address::generate(ctx.env());
            ctx.sac().set_authorized(&standby, &true);
            ctx.fund_stable(&standby, 50_000 * STABLE_UNIT);
            let stable = TokenClient::new(ctx.env(), &ctx.stable);
            let before = stable.balance(&standby);
            ctx.pool().submit(&standby, &standby, &standby, &atomic_fill(&ctx));
            let paid = (before - stable.balance(&standby)) as f64 / STABLE_UNIT as f64;
            let got = ctx.tbenji_bal(&standby) as f64 / SCALAR_7 as f64;
            let value = got * nav as f64 / SCALAR_7 as f64;
            let ivy_left = ctx.pool().get_positions(&ctx.ivy).liabilities.len();
            println!(
                "{label:>18} | pct {pct:>3} | ledger +{offset:>3} | paid {paid:>9.2} | got {got:>9.2} tBENJI | worth {value:>9.2} | P&L {:>+7.2}% | ivy debt left: {}",
                (value - paid) / paid * 100.0,
                ivy_left > 0
            );
        }
    }
}

// =============================================================================================
// Vault v6. Every test below runs against the real Blend v2 contracts.
// =============================================================================================

use sep_40_oracle::testutils::MockPriceOracleClient;
use standby_vault::{StandbyError as Err6, StandbyVault as Vault, StandbyVaultClient as VaultClient};

/// The vault these tests replaced, as deployed on testnet, to show what changed.
mod v5 {
    soroban_sdk::contractimport!(file = "../../../wasm/standby_vault_v5.wasm");
}

const NOTICE: u32 = 401;
const DAY: u64 = 24 * 60 * 60;

struct V<'a> {
    c: VaultClient<'a>,
    ctx: &'a Ctx<'a>,
}

impl<'a> V<'a> {
    fn new(ctx: &'a Ctx<'a>) -> Self {
        let e = ctx.env();
        let id = e.register(Vault, (ctx.stable.clone(), ctx.fixture.pool_factory.address.clone(), NOTICE, DAY, 100 * STABLE_UNIT));
        ctx.sac().set_authorized(&id, &true);
        V { c: VaultClient::new(e, &id), ctx }
    }
    /// An issuer-approved provider with `amount` committed at `bps`.
    fn provider(&self, amount: i128, bps: u32) -> Address {
        let p = Address::generate(self.ctx.env());
        self.ctx.sac().set_authorized(&p, &true);
        self.ctx.fund_stable(&p, amount * STABLE_UNIT);
        self.commit(&p, amount, bps);
        p
    }
    fn commit(&self, p: &Address, amount: i128, bps: u32) {
        self.c.commit(p, &self.ctx.pool, &self.ctx.tbenji, &(amount * STABLE_UNIT), &bps);
    }
    fn get(&self, p: &Address) -> standby_vault::Commitment { self.c.get_commitment(p, &self.ctx.pool, &self.ctx.tbenji).unwrap() }
    fn code(&self, user: &Address) -> u32 { self.c.check(&self.ctx.pool, user, &self.ctx.tbenji).code }
    fn settle_at(&self, user: &Address) -> u32 { self.c.check(&self.ctx.pool, user, &self.ctx.tbenji).settle_at }
    fn run(&self, user: &Address) -> SVec<Address> { self.c.execute(&self.ctx.pool, user, &self.ctx.tbenji) }
    /// The error `execute` reverts with. Also asserts that `check` predicted it.
    fn refused(&self, user: &Address) -> u32 {
        let err = self.c.try_execute(&self.ctx.pool, user, &self.ctx.tbenji).err().expect("must refuse").unwrap().get_code();
        assert_eq!(err, self.code(user), "check reports what execute does");
        err
    }
    fn stable_bal(&self, who: &Address) -> i128 { TokenClient::new(self.ctx.env(), &self.ctx.stable).balance(who) }
    fn cleared(&self, user: &Address) -> bool { self.ctx.pool().get_positions(user).liabilities.is_empty() }
    /// Received exactly its quote for what it paid.
    fn paid_at_quote(&self, p: &Address, bps: u32) {
        let c = self.get(p);
        assert!(c.filled > 0);
        // Never less. A late settlement buys twice, and each purchase rounds in the provider's favour.
        let quote = self.c.quote(&self.ctx.pool, &self.ctx.tbenji, &c.filled, &bps);
        assert!(c.seized >= quote && c.seized <= quote + 20, "got {}, quote {quote}", c.seized);
        assert_eq!(self.ctx.tbenji_bal(p), c.seized);
    }
}

/// Move to exactly `offset` ledgers after `user`'s auction opened.
fn go_to(ctx: &Ctx, user: &Address, offset: u32) {
    let at = ctx.pool().get_auction(&0, user).block + offset;
    let now = ctx.env().ledger().sequence();
    assert!(at >= now);
    if at > now { advance_ledgers(ctx, (at - now) as u64); }
}

/// Another borrower with a loan identical to Ivy's.
fn borrower(ctx: &Ctx) -> Address {
    let e = ctx.env();
    let b = Address::generate(e);
    ctx.sac().set_authorized(&b, &true);
    ctx.sac().mint(&b, &(10_000 * SCALAR_7));
    ctx.pool().submit(&b, &b, &b, &svec![e,
        req(RequestType::SupplyCollateral, &ctx.tbenji, 10_000 * SCALAR_7),
        req(RequestType::Borrow, &ctx.stable, 8_000 * STABLE_UNIT)]);
    b
}

fn open_auction(ctx: &Ctx, user: &Address) {
    let e = ctx.env();
    for pct in 1..=100u32 {
        if matches!(ctx.pool().try_new_auction(&0, user, &svec![e, ctx.stable.clone()], &svec![e, ctx.tbenji.clone()], &pct), Ok(Ok(_))) { return; }
    }
    panic!("no liquidation percent accepted");
}

use soroban_sdk::testutils::Ledger as _;

// ---- quotes and timing

#[test]
fn v6_cheapest_provider_settles_at_exactly_its_quote_and_the_borrower_is_refunded() {
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let meridian = v.provider(20_000, 300);
    let northwind = v.provider(20_000, 150);
    markdown_and_open_auction(&ctx);
    go_to(&ctx, &ctx.ivy, 200);
    ctx.env().set_auths(&[]); // real auth from here: a keeper needs none
    assert_eq!(v.run(&ctx.ivy), svec![ctx.env(), northwind.clone()]);
    v.paid_at_quote(&northwind, 150);
    assert_eq!(v.get(&meridian).fills, 0);
    assert!(v.cleared(&ctx.ivy));
    assert!(ctx.tbenji_bal(&ctx.ivy) > 0, "collateral beyond the quote goes back to the borrower");
    assert_eq!(ctx.tbenji_bal(&v.c.address), 0, "the vault keeps nothing");
    assert_eq!(v.refused(&ctx.ivy), Err6::NoAuction as u32, "an auction settles once");
}

#[test]
fn v6_settlement_opens_at_the_first_ledger_that_meets_the_quote() {
    // cheaper quotes can settle earlier; there is no fixed ledger
    let mut last = 0;
    for bps in [0u32, 150, 300] {
        let (ctx, _) = setup(true);
        let v = V::new(&ctx);
        let p = v.provider(20_000, bps);
        markdown_and_open_auction(&ctx);
        go_to(&ctx, &ctx.ivy, 1);
        let at = v.settle_at(&ctx.ivy);
        println!("quote {bps} bps settles at +{at}");
        assert!(at > last && at <= 200);
        last = at;
        go_to(&ctx, &ctx.ivy, at - 1);
        assert_eq!(v.refused(&ctx.ivy), Err6::TooEarly as u32);
        go_to(&ctx, &ctx.ivy, at);
        v.run(&ctx.ivy);
        v.paid_at_quote(&p, bps);
    }
}

#[test]
fn v6_a_provider_is_never_paid_less_than_its_quote() {
    // At +200 the whole lot is worth about 5% more than the debt, less than this 10% quote.
    // v5 filled anyway and handed over the smaller amount. v6 waits until the auction really pays it.
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let p = v.provider(20_000, 1_000);
    markdown_and_open_auction(&ctx);
    go_to(&ctx, &ctx.ivy, 200);
    assert_eq!(v.refused(&ctx.ivy), Err6::TooEarly as u32);
    let at = v.settle_at(&ctx.ivy);
    println!("10% quote settles at +{at}");
    assert!(at > 200);
    go_to(&ctx, &ctx.ivy, at);
    v.run(&ctx.ivy);
    v.paid_at_quote(&p, 1_000);
}

#[test]
fn v6_split_settlement_pays_each_provider_its_own_quote() {
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let cheap = v.provider(3_000, 150);
    let dear = v.provider(20_000, 300);
    markdown_and_open_auction(&ctx);
    go_to(&ctx, &ctx.ivy, 200);
    assert_eq!(v.run(&ctx.ivy), svec![ctx.env(), cheap.clone(), dear.clone()]);
    v.paid_at_quote(&cheap, 150);
    v.paid_at_quote(&dear, 300);
    assert!(v.get(&cheap).filled > 2_900 * STABLE_UNIT, "cheap capital is used up first");
    assert!(v.cleared(&ctx.ivy));
    assert_eq!(ctx.tbenji_bal(&v.c.address), 0);
}

#[test]
fn v6_partial_liquidation_after_a_mild_markdown() {
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let p = v.provider(20_000, 150);
    let pct = markdown_to(&ctx, 0_9300000);
    go_to(&ctx, &ctx.ivy, 200);
    v.run(&ctx.ivy);
    v.paid_at_quote(&p, 150);
    println!("mild markdown: liquidated {pct}%, {} STABLE repaid", v.get(&p).filled / STABLE_UNIT);
    assert!(pct < 100 && !v.cleared(&ctx.ivy), "the rest of the loan stays open");
}

// ---- bound capital

/// A contract that looks like a Blend pool but only takes the allowance it is given.
#[contract]
pub struct FakePool;
#[contractimpl]
impl FakePool {
    pub fn __constructor(e: Env, real: Address, debt: Address, coll: Address) {
        e.storage().instance().set(&0u32, &(real, debt, coll));
    }
    pub fn get_auction(e: Env, _auction_type: u32, _user: Address) -> standby_vault::AuctionData {
        let (_, debt, coll): (Address, Address, Address) = e.storage().instance().get(&0u32).unwrap();
        standby_vault::AuctionData {
            bid: soroban_sdk::map![&e, (debt, 9_000 * STABLE_UNIT)],
            lot: soroban_sdk::map![&e, (coll, 20_000 * SCALAR_7)],
            block: e.ledger().sequence() - 200,
        }
    }
    pub fn get_config(e: Env) -> standby_vault::PoolConfig {
        let (real, _, _): (Address, Address, Address) = e.storage().instance().get(&0u32).unwrap();
        standby_vault::PoolClient::new(&e, &real).get_config()
    }
    pub fn get_reserve(e: Env, asset: Address) -> standby_vault::Reserve {
        let (real, _, _): (Address, Address, Address) = e.storage().instance().get(&0u32).unwrap();
        standby_vault::PoolClient::new(&e, &real).get_reserve(&asset)
    }
    pub fn submit_with_allowance(e: Env, from: Address, _spender: Address, _to: Address, _requests: soroban_sdk::Val) {
        let (_, debt, _): (Address, Address, Address) = e.storage().instance().get(&0u32).unwrap();
        let t = TokenClient::new(&e, &debt);
        let me = e.current_contract_address();
        t.transfer_from(&me, &from, &me, &t.allowance(&from, &me));
    }
}

#[test]
fn v6_fake_pool_drains_v5_but_is_refused_by_v6() {
    let (ctx, _) = setup(true);
    let e = ctx.env();
    let fake = e.register(FakePool, (ctx.pool.clone(), ctx.stable.clone(), ctx.tbenji.clone()));
    advance_ledgers(&ctx, 300);
    ctx.sac().set_authorized(&fake, &true); // not needed by an attacker who brings their own collateral token

    // v5: anyone calls execute with the fake pool and the provider's capital is gone.
    let old = v5::Client::new(e, &e.register(v5::WASM, (ctx.stable.clone(), 50u32)));
    ctx.sac().set_authorized(&old.address, &true);
    let p = Address::generate(e);
    ctx.sac().set_authorized(&p, &true);
    ctx.fund_stable(&p, 10_000 * STABLE_UNIT);
    old.commit(&p, &(10_000 * STABLE_UNIT), &150);
    e.set_auths(&[]);
    old.execute(&fake, &ctx.ivy, &ctx.tbenji);
    let stable = TokenClient::new(e, &ctx.stable);
    println!("v5: fake pool took {} STABLE", stable.balance(&fake) / STABLE_UNIT);
    assert_eq!(stable.balance(&fake), 10_000 * STABLE_UNIT);
    assert_eq!(ctx.tbenji_bal(&p), 0);

    // v6: refused, and nobody can commit capital to it either.
    e.mock_all_auths();
    let v = V::new(&ctx);
    let q = v.provider(10_000, 150);
    let r = v.c.try_execute(&fake, &ctx.ivy, &ctx.tbenji);
    assert_eq!(r.err().unwrap().unwrap(), Err6::UnknownPool.into());
    assert!(v.c.try_commit(&q, &fake, &ctx.tbenji, &(100 * STABLE_UNIT), &150).is_err());
    assert_eq!(v.stable_bal(&v.c.address), 10_000 * STABLE_UNIT);
}

#[test]
fn v6_capital_only_covers_the_market_it_was_committed_to() {
    let (ctx, _) = setup(true);
    let e = ctx.env();
    // a second Blend pool the factory vouches for
    let admin = ctx.fixture.bombadil.clone();
    let (name, oracle) = (soroban_sdk::String::from_str(e, "Other"), ctx.fixture.oracle.address.clone());
    let other = if std::env::var("BLEND_WASM").is_ok() {
        // the real factory deploys and records it
        ctx.fixture.pool_factory.deploy(&admin, &name, &soroban_sdk::BytesN::from_array(e, &[7; 32]), &oracle, &0_1000000u32, &4u32, &1_0000000i128)
    } else {
        // the mock factory ignores the salt, so register the pool and vouch for it by hand
        let id = e.register(pool::PoolContract, (admin.clone(), name, oracle, 0_1000000u32, 4u32, 1_0000000i128, ctx.fixture.backstop.address.clone(), admin));
        e.invoke_contract::<()>(&ctx.fixture.pool_factory.address, &Symbol::new(e, "set_pool"), soroban_sdk::vec![e, soroban_sdk::IntoVal::into_val(&id, e)]);
        id
    };
    let v = V::new(&ctx);
    let p = Address::generate(e);
    ctx.sac().set_authorized(&p, &true);
    ctx.fund_stable(&p, 20_000 * STABLE_UNIT);
    v.c.commit(&p, &other, &ctx.tbenji, &(20_000 * STABLE_UNIT), &150);
    markdown_and_open_auction(&ctx);
    go_to(&ctx, &ctx.ivy, 200);
    assert_eq!(v.c.coverage(&other, &ctx.tbenji).available, 20_000 * STABLE_UNIT);
    assert_eq!(v.c.coverage(&ctx.pool, &ctx.tbenji).available, 0);
    assert_eq!(v.refused(&ctx.ivy), Err6::NoCapacity as u32);
}

#[test]
fn v6_only_issuer_approved_providers_can_commit() {
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let p = Address::generate(ctx.env());
    ctx.fund_stable(&p, 5_000 * STABLE_UNIT);
    let r = v.c.try_commit(&p, &ctx.pool, &ctx.tbenji, &(5_000 * STABLE_UNIT), &100);
    assert_eq!(r.err().unwrap().unwrap(), Err6::NotApproved.into());
    ctx.sac().set_authorized(&p, &true);
    assert_eq!(v.c.try_commit(&p, &ctx.pool, &ctx.tbenji, &1, &100).err().unwrap().unwrap(), Err6::BadAmount.into(), "no dust commitments");
    v.commit(&p, 5_000, 100);
}

// ---- cover holds during a liquidation

#[test]
fn v6_notice_does_not_pull_cover_from_an_open_liquidation() {
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let p = v.provider(10_000, 150);
    markdown_and_open_auction(&ctx);
    // the provider sees the auction and tries to leave
    v.c.request_withdraw(&p, &ctx.pool, &ctx.tbenji, &(10_000 * STABLE_UNIT));
    assert_eq!(v.c.coverage(&ctx.pool, &ctx.tbenji).available, 0, "no longer counts for new loans");
    go_to(&ctx, &ctx.ivy, 200);
    assert_eq!(v.c.try_withdraw(&p, &ctx.pool, &ctx.tbenji).err().unwrap().unwrap(), Err6::NoticeNotOver.into());
    v.run(&ctx.ivy); // still settles from that capital
    v.paid_at_quote(&p, 150);
    // what is left can go once notice is over
    advance_ledgers(&ctx, 250);
    let left = v.get(&p).amount;
    assert_eq!(v.c.withdraw(&p, &ctx.pool, &ctx.tbenji), left);
    assert_eq!(v.stable_bal(&v.c.address), 0);
    assert!(v.c.providers(&ctx.pool, &ctx.tbenji).is_empty());
}

#[test]
fn v6_capital_under_notice_does_not_cover_later_liquidations() {
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let meridian = v.provider(20_000, 300);
    let northwind = v.provider(20_000, 150);
    v.c.request_withdraw(&northwind, &ctx.pool, &ctx.tbenji, &(20_000 * STABLE_UNIT));
    advance_ledgers(&ctx, 2);
    markdown_and_open_auction(&ctx);
    go_to(&ctx, &ctx.ivy, 200);
    assert_eq!(v.run(&ctx.ivy), svec![ctx.env(), meridian], "skipped even though it is cheaper");
    advance_ledgers(&ctx, 250);
    assert_eq!(v.c.withdraw(&northwind, &ctx.pool, &ctx.tbenji), 20_000 * STABLE_UNIT);
}

#[test]
fn v6_notice_always_outlasts_an_open_auction() {
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let p = v.provider(10_000, 150);
    markdown_and_open_auction(&ctx);
    v.c.request_withdraw(&p, &ctx.pool, &ctx.tbenji, &(10_000 * STABLE_UNIT));
    go_to(&ctx, &ctx.ivy, 399); // last ledger where Blend still asks for any debt
    assert!(v.c.try_withdraw(&p, &ctx.pool, &ctx.tbenji).is_err());
    // and a vault with a shorter notice cannot be created
    let e = ctx.env();
    let f = ctx.fixture.pool_factory.address.clone();
    let make = |notice: u32, age: u64| std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        e.register(Vault, (ctx.stable.clone(), f.clone(), notice, age, 1i128));
    }));
    assert!(make(400, DAY).is_err());
    assert!(make(401, DAY + 1).is_err());
}

#[test]
fn v6_a_worse_quote_does_not_apply_to_an_open_liquidation() {
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let p = v.provider(10_000, 150);
    ctx.fund_stable(&p, 1_000 * STABLE_UNIT);
    markdown_and_open_auction(&ctx);
    for bps in [900u32, 1_000] { // twice, to try to push the old quote out
        v.commit(&p, 100, bps);
        advance_ledgers(&ctx, 1);
    }
    assert_eq!(v.get(&p).discount_bps, 1_000);
    go_to(&ctx, &ctx.ivy, 200);
    v.run(&ctx.ivy);
    v.paid_at_quote(&p, 150);
}

#[test]
fn v6_a_new_quote_applies_to_later_liquidations_and_a_better_one_at_once() {
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let p = v.provider(10_000, 300);
    ctx.fund_stable(&p, 1_000 * STABLE_UNIT);
    markdown_and_open_auction(&ctx);
    v.commit(&p, 100, 100); // better for the borrower: applies now
    go_to(&ctx, &ctx.ivy, 200);
    v.run(&ctx.ivy);
    v.paid_at_quote(&p, 100);

    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let p = v.provider(10_000, 100);
    ctx.fund_stable(&p, 1_000 * STABLE_UNIT);
    v.commit(&p, 100, 300); // worse, but before the auction opens
    advance_ledgers(&ctx, 2);
    markdown_and_open_auction(&ctx);
    go_to(&ctx, &ctx.ivy, 200);
    v.run(&ctx.ivy);
    v.paid_at_quote(&p, 300);
}

// ---- refusals

#[test]
fn v6_stale_price_is_refused_until_the_oracle_updates() {
    let (ctx, _) = setup(true);
    let e = ctx.env();
    let v = V::new(&ctx);
    let p = v.provider(20_000, 150);
    markdown_and_open_auction(&ctx);
    go_to(&ctx, &ctx.ivy, 200);
    let prices = svec![e, 2000_0000000, 1_0000000, 0_1000000, 1_0000000, 0_8500000];
    let oracle = MockPriceOracleClient::new(e, &ctx.fixture.oracle.address);
    oracle.set_price(&prices, &(e.ledger().timestamp() - DAY - 600));
    assert_eq!(v.refused(&ctx.ivy), Err6::StalePrice as u32);
    assert_eq!(v.get(&p).filled, 0);
    oracle.set_price_stable(&prices);
    v.run(&ctx.ivy);
    v.paid_at_quote(&p, 150);
}

#[test]
fn v6_insufficient_cover_is_refused_and_moves_nothing() {
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let a = v.provider(3_000, 150);
    let b = v.provider(3_000, 200);
    markdown_and_open_auction(&ctx);
    go_to(&ctx, &ctx.ivy, 200);
    let c = v.c.check(&ctx.pool, &ctx.ivy, &ctx.tbenji);
    println!("needs {} STABLE, has {}", c.debt / STABLE_UNIT, c.capacity / STABLE_UNIT);
    assert_eq!(v.refused(&ctx.ivy), Err6::NoCapacity as u32);
    assert_eq!(v.get(&a).filled + v.get(&b).filled, 0);
    let c = v.provider(4_000, 300); // new capital arrives in time
    assert_eq!(v.run(&ctx.ivy), svec![ctx.env(), a, b, c]);
    assert!(v.cleared(&ctx.ivy));
}

#[test]
fn v6_issuer_freezes() {
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let meridian = v.provider(20_000, 300);
    let northwind = v.provider(20_000, 150);
    let market = || v.c.market(&ctx.pool, &ctx.tbenji);
    let sac = ctx.sac();
    markdown_and_open_auction(&ctx);
    go_to(&ctx, &ctx.ivy, 200);

    sac.set_authorized(&v.c.address, &false);
    assert_eq!(market().paused, 1);
    assert_eq!(v.refused(&ctx.ivy), Err6::MarketPaused as u32);
    sac.set_authorized(&v.c.address, &true);

    sac.set_authorized(&ctx.pool, &false);
    assert_eq!(market().paused, 2);
    assert_eq!(v.refused(&ctx.ivy), Err6::MarketPaused as u32);
    sac.set_authorized(&ctx.pool, &true);

    sac.set_authorized(&northwind, &false);
    sac.set_authorized(&meridian, &false);
    assert_eq!((market().eligible, market().frozen, market().capacity), (0, 2, 0));
    assert_eq!(v.refused(&ctx.ivy), Err6::NoCapacity as u32);

    sac.set_authorized(&meridian, &true); // northwind stays frozen: the fill routes around it
    assert_eq!((market().eligible, market().frozen, market().largest), (1, 1, 20_000 * STABLE_UNIT));
    assert_eq!(v.run(&ctx.ivy), svec![ctx.env(), meridian]);
    assert_eq!(v.get(&northwind).fills, 0);
    assert!(v.cleared(&ctx.ivy));
}

#[test]
fn v6_a_frozen_borrowers_refund_is_held_then_claimed() {
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    v.provider(20_000, 150);
    markdown_and_open_auction(&ctx);
    go_to(&ctx, &ctx.ivy, 200);
    ctx.sac().set_authorized(&ctx.ivy, &false);
    v.run(&ctx.ivy);
    let owed = v.c.owed(&ctx.ivy, &ctx.tbenji);
    assert!(owed > 0 && ctx.tbenji_bal(&v.c.address) == owed);
    assert!(v.c.try_claim_refund(&ctx.ivy, &ctx.tbenji).is_err(), "still frozen");
    assert_eq!(v.c.owed(&ctx.ivy, &ctx.tbenji), owed, "a failed claim changes nothing");
    ctx.sac().set_authorized(&ctx.ivy, &true);
    assert_eq!(v.c.claim_refund(&ctx.ivy, &ctx.tbenji), owed);
    assert_eq!(ctx.tbenji_bal(&ctx.ivy), owed);
    assert!(v.c.try_claim_refund(&ctx.ivy, &ctx.tbenji).is_err());
}

// ---- stress

#[test]
fn stress_simultaneous_liquidations_use_up_cover_then_refuse() {
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let a = v.provider(9_000, 150);
    let b = v.provider(9_000, 300);
    let users = [ctx.ivy.clone(), borrower(&ctx), borrower(&ctx)];
    markdown_and_open_auction(&ctx);
    for u in &users[1..] { open_auction(&ctx, u); }
    go_to(&ctx, &users[2], 200);
    v.run(&users[0]);
    v.run(&users[1]);
    assert_eq!(v.refused(&users[2]), Err6::NoCapacity as u32, "18,000 covers two of three 8,000 loans");
    assert!(v.cleared(&users[0]) && v.cleared(&users[1]) && !v.cleared(&users[2]));
    let spent = v.get(&a).filled + v.get(&b).filled;
    assert_eq!(v.stable_bal(&v.c.address), 18_000 * STABLE_UNIT - spent, "every unit is accounted for");
    v.provider(9_000, 500); // a third provider arrives
    v.run(&users[2]);
    assert!(v.cleared(&users[2]));
    println!("three liquidations, {} STABLE repaid", spent / STABLE_UNIT);
}

#[test]
fn stress_nav_halves() {
    // $1.00 -> $0.50: 10,000 shares are worth 5,000 against 8,000 of debt. No buyer can make lenders whole. Standby
    // still settles at its quote, later in the auction; what is not repaid is Blend's bad debt.
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let p = v.provider(20_000, 150);
    markdown_to(&ctx, 0_5000000);
    go_to(&ctx, &ctx.ivy, 200);
    assert_eq!(v.refused(&ctx.ivy), Err6::TooEarly as u32);
    let at = v.settle_at(&ctx.ivy);
    go_to(&ctx, &ctx.ivy, at);
    v.run(&ctx.ivy);
    v.paid_at_quote(&p, 150);
    let repaid = v.get(&p).filled / STABLE_UNIT;
    println!("NAV 0.50: settled at +{at}, {repaid} of ~8,000 repaid");
    assert!(repaid > 4_800 && repaid < 5_000, "lenders recover the collateral's value less the quote");
}

#[test]
fn stress_nav_moves_during_the_auction() {
    // NAV falls again after the auction opens: the settlement ledger moves with it.
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let p = v.provider(20_000, 150);
    markdown_and_open_auction(&ctx);
    go_to(&ctx, &ctx.ivy, 150);
    let first = v.settle_at(&ctx.ivy);
    let e = ctx.env();
    ctx.fixture.oracle.set_price_stable(&svec![e, 2000_0000000, 1_0000000, 0_1000000, 1_0000000, 0_7500000]);
    let second = v.settle_at(&ctx.ivy);
    println!("settlement moved from +{first} to +{second}");
    assert!(second > first);
    go_to(&ctx, &ctx.ivy, first);
    assert_eq!(v.refused(&ctx.ivy), Err6::TooEarly as u32, "a fixed ledger would have underpaid the provider");
    go_to(&ctx, &ctx.ivy, second);
    v.run(&ctx.ivy);
    v.paid_at_quote(&p, 150);
}

#[test]
fn stress_largest_provider_leaves() {
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let big = v.provider(9_000, 300);
    v.provider(6_000, 150);
    assert_eq!(v.c.market(&ctx.pool, &ctx.tbenji).largest, 9_000 * STABLE_UNIT);
    v.c.request_withdraw(&big, &ctx.pool, &ctx.tbenji, &(9_000 * STABLE_UNIT));
    advance_ledgers(&ctx, NOTICE as u64);
    v.c.withdraw(&big, &ctx.pool, &ctx.tbenji);
    markdown_and_open_auction(&ctx);
    go_to(&ctx, &ctx.ivy, 200);
    assert_eq!(v.refused(&ctx.ivy), Err6::NoCapacity as u32, "6,000 left cannot cover 8,000: visible in advance");
}

// ---- lenders before the borrower (v7)

/// What a late settlement did, in debt-asset and collateral units.
struct Late { written_off: i128, credited: i128, credited_kind: i128, refund: i128, filled: i128 }

/// Settle ivy's auction at `offset` and compare the pool's backstop credit before and after.
fn settle_late(ctx: &Ctx, v: &V, ps: &[&Address], offset: u32) -> Late {
    go_to(ctx, &ctx.ivy, offset);
    let credit = |a: &Address| ctx.pool().get_reserve(a).data.backstop_credit;
    let ck = v.c.check(&ctx.pool, &ctx.ivy, &ctx.tbenji);
    let full = ck.debt * 200 / (400 - offset as i128);
    let (c0, k0, b0) = (credit(&ctx.stable), credit(&ctx.tbenji), ctx.tbenji_bal(&ctx.ivy));
    let f0: i128 = ps.iter().map(|p| v.get(p).filled).sum();
    v.run(&ctx.ivy);
    let l = Late { written_off: full - ck.debt, credited: credit(&ctx.stable) - c0, credited_kind: credit(&ctx.tbenji) - k0,
        refund: ctx.tbenji_bal(&ctx.ivy) - b0, filled: ps.iter().map(|p| v.get(p).filled).sum::<i128>() - f0 };
    println!("late +{offset}: written off {}, paid to the pool {} STABLE and {} tBENJI, {} tBENJI back to the borrower",
        l.written_off / STABLE_UNIT, l.credited / STABLE_UNIT, l.credited_kind / 10 / STABLE_UNIT, l.refund / 10 / STABLE_UNIT);
    // The vault keeps nothing: no collateral, and exactly the capital it still owes.
    assert_eq!(ctx.tbenji_bal(&v.c.address), 0);
    assert_eq!(v.stable_bal(&v.c.address), ps.iter().map(|p| v.get(p).amount).sum::<i128>());
    l
}

#[test]
fn v7_a_late_settlement_repays_lenders_before_the_borrower() {
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let p = v.provider(20_000, 150);
    markdown_and_open_auction(&ctx);
    let l = settle_late(&ctx, &v, &[&p], 220); // 10% of the debt is written off
    assert!(l.written_off > 700 * STABLE_UNIT);
    // All of it comes back, out of collateral v6 would have handed to the borrower.
    assert!((l.credited - l.written_off).abs() < STABLE_UNIT, "lenders made whole");
    assert_eq!(l.credited_kind, 0);
    assert!(l.refund > 0, "only then does the borrower get the rest");
    let want = v.c.quote(&ctx.pool, &ctx.tbenji, &l.filled, &150);
    assert!((v.get(&p).seized - want).abs() <= 1, "the provider bought everything at its quote");
}

#[test]
fn v7_very_late_settlement_still_makes_lenders_whole() {
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let (a, b) = (v.provider(3_000, 150), v.provider(9_000, 300));
    markdown_and_open_auction(&ctx);
    let l = settle_late(&ctx, &v, &[&a, &b], 360); // 80% written off
    assert!((l.credited - l.written_off).abs() < STABLE_UNIT && l.written_off > 5_000 * STABLE_UNIT);
}

#[test]
fn v7_without_spare_capital_lenders_are_repaid_in_collateral() {
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let p = v.provider(6_500, 150); // enough for the shrunken bid, not for the write-off
    markdown_and_open_auction(&ctx);
    let l = settle_late(&ctx, &v, &[&p], 250);
    let kind_value = l.credited_kind / 10 * 85 / 100; // tBENJI has 7 decimals, STABLE 6
    assert!(l.credited > 0 && l.credited_kind > 0);
    assert!((l.credited + kind_value - l.written_off).abs() < STABLE_UNIT, "cash plus collateral covers the write-off");
}

#[test]
fn v7_collateral_worth_less_than_the_debt_all_goes_to_lenders() {
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let p = v.provider(20_000, 150);
    markdown_to(&ctx, 0_5000000);
    let l = settle_late(&ctx, &v, &[&p], 320); // well after the quote is met: v6 would refund the borrower here
    assert!(l.refund <= 10, "nothing for the borrower while lenders are short, got {}", l.refund);
    assert!(l.filled > 4_900 * STABLE_UNIT, "lenders recover the collateral's whole value less the quote");
}

#[test]
fn v7_nothing_is_taken_when_the_borrower_still_covers_the_debt() {
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let p = v.provider(20_000, 150);
    markdown_to(&ctx, 0_9300000); // only part of the loan is liquidated, the rest stays covered
    let l = settle_late(&ctx, &v, &[&p], 230);
    assert!(l.written_off > 0 && l.credited < STABLE_UNIT / 100 && l.refund > 0);
    assert!(!v.cleared(&ctx.ivy), "the unpaid part is still the borrower's debt, not bad debt");
}

#[test]
fn v7_on_time_settlement_is_unchanged() {
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let p = v.provider(20_000, 150);
    markdown_and_open_auction(&ctx);
    let l = settle_late(&ctx, &v, &[&p], 200);
    assert_eq!(l.written_off, 0);
    assert!(l.credited < STABLE_UNIT / 100 && l.credited_kind == 0 && l.refund > 0);
    v.paid_at_quote(&p, 150);
}

// ---- fees only for capital able to settle (v7)

#[test]
fn v7_a_frozen_provider_earns_nothing() {
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let (pool, coll) = (&ctx.pool, &ctx.tbenji);
    let (a, b) = (v.provider(5_000, 150), v.provider(5_000, 300));
    let sponsor = Address::generate(ctx.env());
    ctx.fund_stable(&sponsor, 2_000 * STABLE_UNIT);
    v.c.fund_fees(&sponsor, pool, coll, &(1_000 * STABLE_UNIT), &1_000);
    let near = |x: i128, y: i128| (x - y * STABLE_UNIT).abs() < 10;
    advance_ledgers(&ctx, 100);
    v.c.sync(pool, coll);
    ctx.sac().set_authorized(&a, &false);
    advance_ledgers(&ctx, 200);
    assert!(near(v.get(&a).fees, 50) && near(v.get(&b).fees, 250), "the able provider earns the whole fee");
    v.c.sync(pool, coll);
    ctx.sac().set_authorized(&a, &true);
    v.c.sync(pool, coll);
    advance_ledgers(&ctx, 100);
    assert!(near(v.get(&a).fees, 100) && near(v.get(&b).fees, 300), "both earn again once the freeze is lifted");
    // Unfreezing without a sync does not win back time already found frozen.
    v.c.sync(pool, coll);
    ctx.sac().set_authorized(&a, &false);
    v.c.sync(pool, coll);
    advance_ledgers(&ctx, 100);
    ctx.sac().set_authorized(&a, &true);
    assert!(near(v.get(&a).fees, 100) && near(v.get(&b).fees, 400));
}

#[test]
fn v7_fees_pause_while_nobody_can_settle() {
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let (pool, coll) = (&ctx.pool, &ctx.tbenji);
    let a = v.provider(5_000, 150);
    let sponsor = Address::generate(ctx.env());
    ctx.fund_stable(&sponsor, 2_000 * STABLE_UNIT);
    v.c.fund_fees(&sponsor, pool, coll, &(1_000 * STABLE_UNIT), &1_000);
    let near = |x: i128, y: i128| (x - y * STABLE_UNIT).abs() < 10;
    for who in [v.c.address.clone(), ctx.pool.clone(), a.clone()] {
        let (fees, left) = (v.get(&a).fees, v.c.fee_stream(pool, coll).end - ctx.env().ledger().sequence());
        v.c.sync(pool, coll);
        ctx.sac().set_authorized(&who, &false);
        advance_ledgers(&ctx, 150);
        v.c.sync(pool, coll);
        assert_eq!(v.get(&a).fees, fees, "no settlement possible, no fee");
        assert_eq!(v.c.fee_stream(pool, coll).end - ctx.env().ledger().sequence(), left, "the sponsor keeps the time");
        ctx.sac().set_authorized(&who, &true);
        v.c.sync(pool, coll);
    }
    advance_ledgers(&ctx, 2_000);
    assert!(near(v.get(&a).fees, 1_000), "every unit funded is still paid, for capital that was able to settle");
}

// ---- standby fees

#[test]
fn v6_standby_fees_are_shared_by_standby_capital() {
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let a = v.provider(6_000, 150);
    let b = v.provider(3_000, 300);
    let sponsor = Address::generate(ctx.env());
    ctx.fund_stable(&sponsor, 1_000 * STABLE_UNIT);
    v.c.fund_fees(&sponsor, &ctx.pool, &ctx.tbenji, &(900 * STABLE_UNIT), &1_000);
    advance_ledgers(&ctx, 500);
    let near = |x: i128, y: i128| (x - y * STABLE_UNIT).abs() < 10;
    assert!(near(v.get(&a).fees, 300) && near(v.get(&b).fees, 150), "2:1, like their capital");
    v.c.request_withdraw(&a, &ctx.pool, &ctx.tbenji, &(6_000 * STABLE_UNIT)); // stops earning
    advance_ledgers(&ctx, 600);
    assert!(near(v.get(&a).fees, 300) && near(v.get(&b).fees, 600));
    let before = v.stable_bal(&b);
    let got = v.c.claim_fees(&b, &ctx.pool, &ctx.tbenji);
    assert!(near(got, 600) && v.stable_bal(&b) - before == got);
    assert!(v.c.try_claim_fees(&b, &ctx.pool, &ctx.tbenji).is_err());
    assert_eq!(v.get(&b).amount, 3_000 * STABLE_UNIT, "fees never touch committed capital");
}

#[test]
fn v6_a_running_fee_stream_cannot_be_diluted() {
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    v.provider(6_000, 150);
    let s = Address::generate(ctx.env());
    ctx.fund_stable(&s, 2_000 * STABLE_UNIT);
    v.c.fund_fees(&s, &ctx.pool, &ctx.tbenji, &(1_000 * STABLE_UNIT), &1_000);
    assert!(v.c.try_fund_fees(&s, &ctx.pool, &ctx.tbenji, &1, &100_000).is_err());
    advance_ledgers(&ctx, 100);
    v.c.fund_fees(&s, &ctx.pool, &ctx.tbenji, &(100 * STABLE_UNIT), &1_000); // extend at the same rate
}

/// Random commits, notices, withdrawals, fee funding, claims and time, from a fixed seed. After every step the vault must hold
/// at least what it owes: all capital, all earned fees and the unstreamed remainder.
#[test]
fn stress_the_vault_always_holds_what_it_owes() {
    let (ctx, _) = setup(true);
    let v = V::new(&ctx);
    let ps: std::vec::Vec<Address> = (0..4).map(|i| v.provider(1_000 + i * 500, 100 * (i as u32 + 1))).collect();
    let sponsor = Address::generate(ctx.env());
    ctx.fund_stable(&sponsor, 1_000_000 * STABLE_UNIT);
    for p in &ps { ctx.fund_stable(p, 1_000_000 * STABLE_UNIT); }
    let (pool, coll) = (&ctx.pool, &ctx.tbenji);
    let mut x: u64 = 0x5eed_cafe;
    let mut rnd = |n: u64| { x ^= x << 13; x ^= x >> 7; x ^= x << 17; x % n };
    let mut done = [0u32; 7];
    for _ in 0..300 {
        let p = &ps[rnd(4) as usize];
        let amt = (100 + rnd(3_000)) as i128 * STABLE_UNIT + rnd(1_000_000) as i128;
        // now and then the issuer freezes or unfreezes a provider or the vault
        if rnd(5) == 0 { ctx.sac().set_authorized(p, &(rnd(2) == 0)); }
        if rnd(12) == 0 { ctx.sac().set_authorized(&v.c.address, &(rnd(3) > 0)); }
        let op = rnd(7) as usize;
        let ok = match op {
            0 => v.c.try_commit(p, pool, coll, &amt, &(rnd(1_001) as u32)).is_ok(),
            1 => v.c.try_request_withdraw(p, pool, coll, &amt).is_ok(),
            2 => v.c.try_withdraw(p, pool, coll).is_ok(),
            3 => v.c.try_fund_fees(&sponsor, pool, coll, &amt, &(1 + rnd(900) as u32)).is_ok(),
            4 => v.c.try_claim_fees(p, pool, coll).is_ok(),
            5 => v.c.try_sync(pool, coll).is_ok(),
            _ => { advance_ledgers(&ctx, 1 + rnd(450)); true }
        };
        if ok { done[op] += 1; }
        let s = v.c.fee_stream(pool, coll);
        let now = ctx.env().ledger().sequence();
        let owed: i128 = ps.iter().map(|p| { let c = v.get(p); c.amount + c.fees }).sum::<i128>()
            + s.rate * s.end.saturating_sub(now) as i128;
        let held = v.stable_bal(&v.c.address);
        assert!(held >= owed, "holds {held}, owes {owed}");
    }
    println!("random run: commit {}, notice {}, withdraw {}, fund {}, claim {}, sync {}, time {}", done[0], done[1], done[2], done[3], done[4], done[5], done[6]);
    assert!(done.iter().all(|n| *n > 3));
}
