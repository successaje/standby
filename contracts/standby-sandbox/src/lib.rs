#![no_std]
//! Practice markets for the public demo. TESTNET ONLY: it hands out test tokens and lets anyone move a price.
//!
//! Each visitor gets their own Blend pool (deployed by the same factory as the main market, so vault v7 accepts it), their
//! own oracle and a house provider, all funded from test tokens this contract holds. It is the issuer's admin for one
//! practice fund token, so approving or freezing a visitor needs no server and no key. A visitor can only affect
//! their own market: every call is signed by them and acts on the pool stored under their address.
use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    xdr::ToXdr, Bytes, contract, contractclient, contracterror, contractimpl, contracttype, panic_with_error, token, vec, Address, BytesN, Env,
    IntoVal, String, Symbol, Val, Vec,
};

#[contracttype]
#[derive(Clone)]
pub enum Asset { Stellar(Address), Other(Symbol) }

#[contracttype]
#[derive(Clone)]
pub struct Request { pub request_type: u32, pub address: Address, pub amount: i128 }

#[contracttype]
#[derive(Clone)]
pub struct ReserveConfig {
    pub index: u32, pub decimals: u32, pub c_factor: u32, pub l_factor: u32, pub util: u32, pub max_util: u32, pub r_base: u32,
    pub r_one: u32, pub r_two: u32, pub r_three: u32, pub reactivity: u32, pub supply_cap: i128, pub enabled: bool,
}

#[contractclient(name = "OracleClient")]
pub trait Oracle {
    fn set_data(e: Env, admin: Address, base: Asset, assets: Vec<Asset>, decimals: u32, resolution: u32);
    fn set_price_stable(e: Env, prices: Vec<i128>);
}

#[contractclient(name = "FactoryClient")]
pub trait Factory {
    fn deploy(e: Env, admin: Address, name: String, salt: BytesN<32>, oracle: Address, backstop_take_rate: u32, max_positions: u32, min_collateral: i128) -> Address;
}

#[contractclient(name = "BackstopClient")]
pub trait Backstop { fn deposit(e: Env, from: Address, pool_address: Address, amount: i128) -> i128; }

#[contractclient(name = "PoolClient")]
pub trait Pool {
    fn queue_set_reserve(e: Env, asset: Address, metadata: ReserveConfig);
    fn set_reserve(e: Env, asset: Address) -> u32;
    fn set_status(e: Env, pool_status: u32);
    fn submit_with_allowance(e: Env, from: Address, spender: Address, to: Address, requests: Vec<Request>) -> Val;
    fn new_auction(e: Env, auction_type: u32, user: Address, bid: Vec<Address>, lot: Vec<Address>, percent: u32) -> Val;
}

#[contractclient(name = "VaultClient")]
pub trait Vault {
    fn commit(e: Env, provider: Address, pool: Address, collateral: Address, amount: i128, discount_bps: u32) -> Val;
    fn fund_fees(e: Env, from: Address, pool: Address, collateral: Address, amount: i128, ledgers: u32) -> i128;
    fn sync(e: Env, pool: Address, collateral: Address) -> Val;
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum SandboxError { AlreadyOpen = 1, NoMarket = 2, WrongStep = 3, BadPrice = 4 }

#[contracttype]
#[derive(Clone)]
pub struct Config {
    pub factory: Address,
    pub backstop: Address,
    pub lp: Address,
    pub debt: Address,
    pub fund: Address, // practice fund token; this contract is its SAC admin
    pub blnd: Address,
    pub vault: Address,
    pub oracle_hash: BytesN<32>,
}

#[contracttype]
#[derive(Clone)]
pub struct Session {
    pub pool: Address,
    pub oracle: Address,
    pub step: u32,  // 1 opened, 2 active and covered, 3 liquidation open
    pub nav: i128,
    pub frozen: bool,
    pub approved: bool,
}

#[contracttype]
enum Key { Config, Session(Address) }

const U: i128 = 1_0000000;
const LP: i128 = 25_000 * U;
const LENT: i128 = 12_000 * U;
pub const HOUSE: i128 = 6_000 * U;
pub const HOUSE_BPS: u32 = 300;
pub const GRANT: i128 = 10_000 * U;
const SHARES: i128 = 10_000 * U;
const LOAN: i128 = 8_000 * U;

fn cfg(e: &Env) -> Config { e.storage().instance().get(&Key::Config).unwrap() }
fn get(e: &Env, who: &Address) -> Session {
    e.storage().persistent().get(&Key::Session(who.clone())).unwrap_or_else(|| panic_with_error!(e, SandboxError::NoMarket))
}
fn put(e: &Env, who: &Address, s: &Session) {
    let k = Key::Session(who.clone());
    e.storage().persistent().set(&k, s);
    e.storage().persistent().extend_ttl(&k, 50_000, 100_000);
    e.storage().instance().extend_ttl(100_000, 500_000);
}
/// Let the contract called next move `amount` of this contract's `asset` to `to`.
fn allow_transfer(e: &Env, asset: &Address, to: &Address, amount: i128) {
    e.authorize_as_current_contract(vec![e, InvokerContractAuthEntry::Contract(SubContractInvocation {
        context: ContractContext {
            contract: asset.clone(),
            fn_name: Symbol::new(e, "transfer"),
            args: (e.current_contract_address(), to.clone(), amount).into_val(e),
        },
        sub_invocations: vec![e],
    })]);
}

/// Blend's factory mixes the pool admin's address into the salt it deploys with.
fn pool_salt(e: &Env, admin: &Address, salt: &BytesN<32>) -> BytesN<32> {
    let mut a = [0u8; 56];
    admin.to_string().copy_into_slice(&mut a);
    let mut b: Bytes = salt.into_val(e);
    b.extend_from_array(&a);
    e.crypto().keccak256(&b).into()
}

#[contract]
pub struct Sandbox;

#[contractimpl]
impl Sandbox {
    pub fn __constructor(e: Env, config: Config) { e.storage().instance().set(&Key::Config, &config); }

    /// Once this contract is the fund token's admin: let itself and the vault hold the token.
    pub fn prepare(e: Env) {
        let c = cfg(&e);
        let fund = token::StellarAssetClient::new(&e, &c.fund);
        fund.set_authorized(&e.current_contract_address(), &true);
        fund.set_authorized(&c.vault, &true);
    }

    /// 1. Deploy the visitor's own oracle and Blend pool.
    pub fn open(e: Env, visitor: Address) -> Session {
        visitor.require_auth();
        if e.storage().persistent().has(&Key::Session(visitor.clone())) { panic_with_error!(&e, SandboxError::AlreadyOpen); }
        let c = cfg(&e);
        let me = e.current_contract_address();
        // Not random: the simulated and the submitted transaction have to reach the same addresses.
        let salt: BytesN<32> = e.crypto().sha256(&visitor.clone().to_xdr(&e)).into();
        let oracle = e.deployer().with_current_contract(salt.clone()).deploy_v2(c.oracle_hash, ());
        let o = OracleClient::new(&e, &oracle);
        o.set_data(&me, &Asset::Other(Symbol::new(&e, "USD")), &vec![&e, Asset::Stellar(c.debt.clone()), Asset::Stellar(c.fund.clone())], &7, &300);
        o.set_price_stable(&vec![&e, U, U]);
        let name = String::from_str(&e, "Standby practice pool");
        // The pool's constructor asks for its admin's approval, and that admin is this contract.
        e.authorize_as_current_contract(vec![&e, InvokerContractAuthEntry::Contract(SubContractInvocation {
            context: ContractContext {
                contract: e.deployer().with_address(c.factory.clone(), pool_salt(&e, &me, &salt)).deployed_address(),
                fn_name: Symbol::new(&e, "__constructor"),
                args: (me.clone(), name.clone(), oracle.clone(), 1_000_000u32, 4u32, U, c.backstop.clone(), c.blnd.clone()).into_val(&e),
            },
            sub_invocations: vec![&e],
        })]);
        let pool = FactoryClient::new(&e, &c.factory).deploy(&me, &name, &salt, &oracle, &1_000_000, &4, &U);
        let s = Session { pool, oracle, step: 1, nav: U, frozen: false, approved: false };
        put(&e, &visitor, &s);
        s
    }

    /// 2. Fund the pool, and commit the house provider's capital with a standby fee running.
    pub fn cover(e: Env, visitor: Address) -> Session {
        visitor.require_auth();
        let mut s = get(&e, &visitor);
        if s.step != 1 { panic_with_error!(&e, SandboxError::WrongStep); }
        let c = cfg(&e);
        let me = e.current_contract_address();
        let pool = PoolClient::new(&e, &s.pool);
        for (asset, factor) in [(&c.debt, 9_500_000u32), (&c.fund, 9_000_000u32)] {
            pool.queue_set_reserve(asset, &ReserveConfig {
                index: 0, decimals: 7, c_factor: factor, l_factor: factor, util: 7_500_000, max_util: 9_500_000, r_base: 100_000,
                r_one: 500_000, r_two: 5_000_000, r_three: 15_000_000, reactivity: 20, supply_cap: 1_000_000_000_000_000_000, enabled: true,
            });
            pool.set_reserve(asset);
        }
        allow_transfer(&e, &c.lp, &c.backstop, LP);
        BackstopClient::new(&e, &c.backstop).deposit(&me, &s.pool, &LP);
        pool.set_status(&0);
        token::StellarAssetClient::new(&e, &c.fund).set_authorized(&s.pool, &true);

        let debt = token::Client::new(&e, &c.debt);
        debt.approve(&me, &s.pool, &LENT, &(e.ledger().sequence() + 1));
        pool.submit_with_allowance(&me, &me, &me, &vec![&e, Request { request_type: 0, address: c.debt.clone(), amount: LENT }]);

        let vault = VaultClient::new(&e, &c.vault);
        allow_transfer(&e, &c.debt, &c.vault, HOUSE);
        vault.commit(&me, &s.pool, &c.fund, &HOUSE, &HOUSE_BPS);
        // About 58 test dollars a day: deliberately high, so a visitor can watch it accrue.
        allow_transfer(&e, &c.debt, &c.vault, 100 * U);
        vault.fund_fees(&me, &s.pool, &c.fund, &(100 * U), &10_000);
        s.step = 2;
        put(&e, &visitor, &s);
        s
    }

    /// The issuer approves the visitor and gives them test dollars, once. They need trustlines for both tokens first.
    pub fn approve(e: Env, visitor: Address) {
        visitor.require_auth();
        let mut s = get(&e, &visitor);
        let c = cfg(&e);
        token::StellarAssetClient::new(&e, &c.fund).set_authorized(&visitor, &true);
        if !s.approved { token::Client::new(&e, &c.debt).transfer(&e.current_contract_address(), &visitor, &GRANT); }
        s.approved = true;
        s.frozen = false;
        put(&e, &visitor, &s);
    }

    /// The issuer freezes or unfreezes the visitor. Fees are shared out first and again after, so the freeze counts at once.
    pub fn freeze(e: Env, visitor: Address, frozen: bool) {
        visitor.require_auth();
        let mut s = get(&e, &visitor);
        if !s.approved { panic_with_error!(&e, SandboxError::WrongStep); }
        let c = cfg(&e);
        let vault = VaultClient::new(&e, &c.vault);
        vault.sync(&s.pool, &c.fund);
        token::StellarAssetClient::new(&e, &c.fund).set_authorized(&visitor, &!frozen);
        vault.sync(&s.pool, &c.fund);
        s.frozen = frozen;
        put(&e, &visitor, &s);
    }

    /// 3. Borrow 8,000 against 10,000 fund shares, mark the fund down to `nav` and open Blend's liquidation auction.
    pub fn crash(e: Env, visitor: Address, nav: i128) -> Session {
        visitor.require_auth();
        let mut s = get(&e, &visitor);
        if s.step != 2 { panic_with_error!(&e, SandboxError::WrongStep); }
        if !(5_000_000..=8_700_000).contains(&nav) { panic_with_error!(&e, SandboxError::BadPrice); }
        let c = cfg(&e);
        let me = e.current_contract_address();
        token::StellarAssetClient::new(&e, &c.fund).mint(&me, &SHARES);
        token::Client::new(&e, &c.fund).approve(&me, &s.pool, &SHARES, &(e.ledger().sequence() + 1));
        let oracle = OracleClient::new(&e, &s.oracle);
        oracle.set_price_stable(&vec![&e, U, U]);
        let pool = PoolClient::new(&e, &s.pool);
        pool.submit_with_allowance(&me, &me, &me, &vec![
            &e,
            Request { request_type: 2, address: c.fund.clone(), amount: SHARES },
            Request { request_type: 4, address: c.debt.clone(), amount: LOAN },
        ]);
        oracle.set_price_stable(&vec![&e, U, nav]);
        pool.new_auction(&0, &me, &vec![&e, c.debt.clone()], &vec![&e, c.fund.clone()], &100);
        s.nav = nav;
        s.step = 3;
        put(&e, &visitor, &s);
        s
    }

    /// Move the practice fund's price, for example during the auction.
    pub fn set_nav(e: Env, visitor: Address, nav: i128) {
        visitor.require_auth();
        let mut s = get(&e, &visitor);
        if !(3_000_000..=12_000_000).contains(&nav) { panic_with_error!(&e, SandboxError::BadPrice); }
        OracleClient::new(&e, &s.oracle).set_price_stable(&vec![&e, U, nav]);
        s.nav = nav;
        put(&e, &visitor, &s);
    }

    pub fn session(e: Env, visitor: Address) -> Option<Session> { e.storage().persistent().get(&Key::Session(visitor)) }
    pub fn config(e: Env) -> Config { cfg(&e) }
}
