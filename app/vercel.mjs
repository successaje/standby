// Vercel's loader can't require() the ES modules inside the SDK's CommonJS build, so load its ES build first and hand it to the server.
import * as sdk from '@stellar/stellar-sdk';
import * as contract from '@stellar/stellar-sdk/contract';
import * as rpc from '@stellar/stellar-sdk/rpc';
globalThis.STELLAR_SDK = { ...sdk, contract: sdk.contract ?? contract, rpc: sdk.rpc ?? rpc };
const { default: handler } = await import('./server.js');
export default handler;
