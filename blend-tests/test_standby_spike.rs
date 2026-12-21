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
    let fixture = create_fixture_with_data(false);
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

// --- vault v2: provider commitments, notice period, cheapest-provider routing ---------------------

use standby_vault::{StandbyVault as VaultV2, StandbyVaultClient as VaultV2Client};

fn v2_setup<'a>(ctx: &Ctx<'a>) -> (VaultV2Client<'a>, Address, Address) {
    let e = ctx.env();
    let vault = e.register(VaultV2, (ctx.stable.clone(), 50u32));
    let client = VaultV2Client::new(e, &vault);
    ctx.sac().set_authorized(&vault, &true); // the issuer approves the vault to hold the collateral briefly
    let meridian = Address::generate(e);
    let northwind = Address::generate(e);
    for p in [&meridian, &northwind] {
        ctx.sac().set_authorized(p, &true); // issuer-approved providers
        ctx.fund_stable(p, 30_000 * STABLE_UNIT);
    }
    client.commit(&meridian, &(20_000 * STABLE_UNIT), &300); // 3% discount
    client.commit(&northwind, &(20_000 * STABLE_UNIT), &150); // 1.5%: cheaper, fills first
    (client, meridian, northwind)
}

#[test]
fn v2_cheapest_available_provider_fills_and_gets_the_shares() {
    let (ctx, supplied) = setup(true);
    assert!(supplied);
    let (vault, meridian, northwind) = v2_setup(&ctx);
    markdown_and_open_auction(&ctx);

    assert!(vault.try_execute(&ctx.pool, &ctx.ivy, &ctx.tbenji).is_err(), "TooEarly before +195");
    advance_ledgers(&ctx, 196);
    ctx.env().set_auths(&[]); // real auth from here: keeper call needs none
    let filler = vault.execute(&ctx.pool, &ctx.ivy, &ctx.tbenji);
    assert_eq!(filler, svec![ctx.env(), northwind.clone()]);
    let c = vault.get_commitment(&northwind).unwrap();
    println!("northwind: spent {} STABLE, seized {} tBENJI, left {}", c.filled as f64 / 1e6, c.seized as f64 / 1e7, c.amount as f64 / 1e6);
    assert!(c.filled > 0 && c.seized > 0 && c.fills == 1);
    assert_eq!(ctx.tbenji_bal(&northwind), c.seized);
    // priced at northwind's 1.5% quote: collateral worth spent / 0.985 at NAV 0.85 (STABLE 6 dp -> tBENJI 7 dp)
    let expect = c.filled * 10 * 1_0000000 * 10_000 / (0_8500000 * 9_850);
    assert_eq!(c.seized, expect);
    let refund = ctx.tbenji_bal(&ctx.ivy);
    println!("ivy refunded {} tBENJI", refund as f64 / 1e7);
    assert!(refund > 0, "collateral beyond the quote goes back to the borrower");
    assert_eq!(ctx.tbenji_bal(&vault.address), 0, "vault keeps nothing");
    assert_eq!(vault.get_commitment(&meridian).unwrap().fills, 0);
    let cov = vault.coverage();
    assert_eq!(cov.committed, 40_000 * STABLE_UNIT - c.filled);
}

#[test]
fn v2_capital_under_notice_is_skipped_and_locked_until_notice_ends() {
    let (ctx, supplied) = setup(true);
    assert!(supplied);
    let (vault, meridian, northwind) = v2_setup(&ctx);

    // northwind (cheapest) gives notice on everything: it stops counting as standby immediately
    vault.request_withdraw(&northwind, &(20_000 * STABLE_UNIT));
    assert_eq!(vault.coverage().available, 20_000 * STABLE_UNIT);
    assert!(vault.try_withdraw(&northwind).is_err(), "NoticeNotOver");

    markdown_and_open_auction(&ctx);
    advance_ledgers(&ctx, 196);
    let filler = vault.execute(&ctx.pool, &ctx.ivy, &ctx.tbenji);
    assert_eq!(filler, svec![ctx.env(), meridian.clone()], "capital under notice is skipped even though it is cheaper");

    // notice (50 ledgers) has passed by now: northwind gets its 20,000 back
    let stable = TokenClient::new(ctx.env(), &ctx.stable);
    let before = stable.balance(&northwind);
    assert_eq!(vault.withdraw(&northwind), 20_000 * STABLE_UNIT);
    assert_eq!(stable.balance(&northwind) - before, 20_000 * STABLE_UNIT);
}

#[test]
fn v2_no_capacity_refuses() {
    let (ctx, supplied) = setup(true);
    assert!(supplied);
    let e = ctx.env();
    let vault = VaultV2Client::new(e, &e.register(VaultV2, (ctx.stable.clone(), 50u32)));
    ctx.sac().set_authorized(&vault.address, &true);
    let tiny = Address::generate(e);
    ctx.sac().set_authorized(&tiny, &true);
    ctx.fund_stable(&tiny, 1_000 * STABLE_UNIT);
    vault.commit(&tiny, &(1_000 * STABLE_UNIT), &100);
    markdown_and_open_auction(&ctx);
    advance_ledgers(&ctx, 196);
    assert!(vault.try_execute(&ctx.pool, &ctx.ivy, &ctx.tbenji).is_err(), "NoCapacity: 1,000 < 8,000 debt");
}

// --- vault v3: fills priced at the winning quote ---------------------------------------------------

#[test]
fn v3_quote_above_lot_value_gives_provider_the_whole_lot_and_no_refund() {
    let (ctx, supplied) = setup(true);
    assert!(supplied);
    let e = ctx.env();
    let vault = VaultV2Client::new(e, &e.register(VaultV2, (ctx.stable.clone(), 50u32)));
    ctx.sac().set_authorized(&vault.address, &true);
    let p = Address::generate(e);
    ctx.sac().set_authorized(&p, &true);
    ctx.fund_stable(&p, 20_000 * STABLE_UNIT);
    vault.commit(&p, &(20_000 * STABLE_UNIT), &1_000); // 10%: wants more than the lot is worth
    markdown_and_open_auction(&ctx);
    advance_ledgers(&ctx, 196);
    vault.execute(&ctx.pool, &ctx.ivy, &ctx.tbenji);
    let c = vault.get_commitment(&p).unwrap();
    assert_eq!(ctx.tbenji_bal(&p), c.seized);
    assert_eq!(ctx.tbenji_bal(&ctx.ivy), 0, "nothing left to refund");
    assert!(c.seized < vault.quote(&ctx.pool, &ctx.tbenji, &c.filled, &1_000), "capped at the lot");
}

#[test]
fn v3_frozen_borrower_refund_is_held_then_claimed() {
    let (ctx, supplied) = setup(true);
    assert!(supplied);
    let (vault, _m, northwind) = v2_setup(&ctx);
    markdown_and_open_auction(&ctx);
    advance_ledgers(&ctx, 196);
    ctx.sac().set_authorized(&ctx.ivy, &false); // issuer freezes the borrower
    assert_eq!(vault.execute(&ctx.pool, &ctx.ivy, &ctx.tbenji), svec![ctx.env(), northwind.clone()], "fill still goes through");
    let owed = vault.owed(&ctx.ivy, &ctx.tbenji);
    assert!(owed > 0);
    assert_eq!(ctx.tbenji_bal(&vault.address), owed);
    assert!(vault.try_claim_refund(&ctx.ivy, &ctx.tbenji).is_err(), "still frozen");
    ctx.sac().set_authorized(&ctx.ivy, &true);
    assert_eq!(vault.claim_refund(&ctx.ivy, &ctx.tbenji), owed);
    assert_eq!(ctx.tbenji_bal(&ctx.ivy), owed);
    assert_eq!(vault.owed(&ctx.ivy, &ctx.tbenji), 0);
}

// --- vault v4: one fill split down the queue -------------------------------------------------------

fn provider_with(ctx: &Ctx, vault: &VaultV2Client, amount: i128, bps: u32) -> Address {
    let p = Address::generate(ctx.env());
    ctx.sac().set_authorized(&p, &true);
    ctx.fund_stable(&p, amount);
    vault.commit(&p, &amount, &bps);
    p
}

#[test]
fn v4_fill_splits_down_the_queue_each_at_its_own_quote() {
    let (ctx, supplied) = setup(true);
    assert!(supplied);
    let e = ctx.env();
    let vault = VaultV2Client::new(e, &e.register(VaultV2, (ctx.stable.clone(), 50u32)));
    ctx.sac().set_authorized(&vault.address, &true);
    let cheap = provider_with(&ctx, &vault, 3_000 * STABLE_UNIT, 150); // too small to cover alone
    let dear = provider_with(&ctx, &vault, 20_000 * STABLE_UNIT, 300);
    markdown_and_open_auction(&ctx);
    advance_ledgers(&ctx, 196);
    e.set_auths(&[]);
    let filled = vault.execute(&ctx.pool, &ctx.ivy, &ctx.tbenji);
    assert_eq!(filled, svec![e, cheap.clone(), dear.clone()], "cheapest first, then the next quote");
    for (p, bps) in [(&cheap, 150u32), (&dear, 300u32)] {
        let c = vault.get_commitment(p).unwrap();
        println!("bps {bps}: spent {} STABLE, got {} tBENJI", c.filled as f64 / 1e6, c.seized as f64 / 1e7);
        assert!(c.filled > 0 && c.fills == 1);
        assert_eq!(c.seized, vault.quote(&ctx.pool, &ctx.tbenji, &c.filled, &bps), "each share priced at its own quote");
        assert_eq!(ctx.tbenji_bal(p), c.seized);
    }
    assert!(vault.get_commitment(&cheap).unwrap().filled > 2_500 * STABLE_UNIT, "cheap provider used most of its capital");
    assert!(ctx.pool().get_positions(&ctx.ivy).liabilities.is_empty(), "whole auction filled");
    assert!(ctx.tbenji_bal(&ctx.ivy) > 0, "borrower refunded");
    assert_eq!(ctx.tbenji_bal(&vault.address), 0);
}

#[test]
fn v4_capacity_counts_in_aggregate() {
    let (ctx, supplied) = setup(true);
    assert!(supplied);
    let e = ctx.env();
    let vault = VaultV2Client::new(e, &e.register(VaultV2, (ctx.stable.clone(), 50u32)));
    ctx.sac().set_authorized(&vault.address, &true);
    // no single provider covers the ~8,000 debt, together they do
    let a = provider_with(&ctx, &vault, 5_000 * STABLE_UNIT, 200);
    let b = provider_with(&ctx, &vault, 5_000 * STABLE_UNIT, 250);
    markdown_and_open_auction(&ctx);
    advance_ledgers(&ctx, 196);
    assert_eq!(vault.execute(&ctx.pool, &ctx.ivy, &ctx.tbenji), svec![e, a, b]);
    assert!(ctx.pool().get_positions(&ctx.ivy).liabilities.is_empty());
}

// --- vault v5: issuer freezes --------------------------------------------------------------------

#[test]
fn v5_frozen_provider_is_skipped_and_the_fill_routes_to_the_next_quote() {
    let (ctx, supplied) = setup(true);
    assert!(supplied);
    let (vault, meridian, northwind) = v2_setup(&ctx);
    markdown_and_open_auction(&ctx);
    advance_ledgers(&ctx, 196);
    ctx.sac().set_authorized(&northwind, &false); // issuer freezes the cheapest provider
    let m = vault.market(&ctx.pool, &ctx.tbenji);
    assert_eq!((m.paused, m.eligible, m.frozen), (0, 1, 1));
    assert_eq!(m.capacity, 20_000 * STABLE_UNIT, "only meridian's capital still counts");
    assert_eq!(vault.execute(&ctx.pool, &ctx.ivy, &ctx.tbenji), svec![ctx.env(), meridian.clone()], "routes around the freeze");
    assert_eq!(vault.get_commitment(&northwind).unwrap().fills, 0);
    assert!(ctx.pool().get_positions(&ctx.ivy).liabilities.is_empty(), "liquidation still completes");
}

#[test]
fn v5_frozen_vault_pauses_the_market_until_unfrozen() {
    let (ctx, supplied) = setup(true);
    assert!(supplied);
    let (vault, _m, northwind) = v2_setup(&ctx);
    markdown_and_open_auction(&ctx);
    advance_ledgers(&ctx, 196);
    ctx.sac().set_authorized(&vault.address, &false); // issuer freezes Standby itself
    assert_eq!(vault.market(&ctx.pool, &ctx.tbenji).paused, 1);
    let r = vault.try_execute(&ctx.pool, &ctx.ivy, &ctx.tbenji);
    assert_eq!(r.err().unwrap().unwrap(), standby_vault::StandbyError::MarketPaused.into());
    assert_eq!(vault.get_commitment(&northwind).unwrap().filled, 0, "no capital moved while paused");
    ctx.sac().set_authorized(&vault.address, &true); // issuer lifts the freeze
    assert_eq!(vault.market(&ctx.pool, &ctx.tbenji).paused, 0);
    assert_eq!(vault.execute(&ctx.pool, &ctx.ivy, &ctx.tbenji), svec![ctx.env(), northwind.clone()]);
}

#[test]
fn v5_frozen_pool_pauses_the_market() {
    let (ctx, supplied) = setup(true);
    assert!(supplied);
    let (vault, _m, _n) = v2_setup(&ctx);
    markdown_and_open_auction(&ctx);
    advance_ledgers(&ctx, 196);
    ctx.sac().set_authorized(&ctx.pool, &false);
    assert_eq!(vault.market(&ctx.pool, &ctx.tbenji).paused, 2);
    assert!(vault.try_execute(&ctx.pool, &ctx.ivy, &ctx.tbenji).is_err());
}

#[test]
fn v5_all_providers_frozen_is_no_capacity() {
    let (ctx, supplied) = setup(true);
    assert!(supplied);
    let (vault, meridian, northwind) = v2_setup(&ctx);
    markdown_and_open_auction(&ctx);
    advance_ledgers(&ctx, 196);
    ctx.sac().set_authorized(&meridian, &false);
    ctx.sac().set_authorized(&northwind, &false);
    let m = vault.market(&ctx.pool, &ctx.tbenji);
    assert_eq!((m.eligible, m.frozen, m.capacity), (0, 2, 0));
    let r = vault.try_execute(&ctx.pool, &ctx.ivy, &ctx.tbenji);
    assert_eq!(r.err().unwrap().unwrap(), standby_vault::StandbyError::NoCapacity.into());
}
