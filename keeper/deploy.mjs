// Deploys PriceFeed, OutcomeExchange and Parlay, then writes deployments/<chainId>.json
// and site/deployment.json (the app and the price signer both read it).
//   Elysium:  npm run deploy
//   Local:    RPC_URL=http://127.0.0.1:8545 CHAIN_ID=31337 MOCK_USDC=1 npm run deploy
import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { isAddress } from 'viem';
import { clients, load, CHAIN_ID, RPC, HL_API } from './common.mjs';

const USDC_ELYSIUM = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65';

// Deploying twice would point the site at new, empty contracts and leave the vault behind.
// On a real chain this refuses to run again unless asked to on purpose.
const done = new URL(`../deployments/${CHAIN_ID}.json`, import.meta.url);
if (existsSync(done) && !process.env.MOCK_USDC && !process.argv.includes('--again')) {
  console.log('The contracts are already deployed (deployments/' + CHAIN_ID + '.json). Nothing was done.');
  console.log('Deploying again abandons the current vault and markets. If that is really what you want: node deploy.mjs --again');
  process.exit(0);
}
const { account, pub, wallet } = clients();

async function deploy(name, args = []) {
  const { abi, bytecode } = load(name);
  const hash = await wallet.deployContract({ abi, bytecode, args });
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== 'success') throw new Error(`${name} deployment failed`);
  console.log(`${name.padEnd(16)} ${rc.contractAddress}`);
  return rc.contractAddress;
}

// who signs prices: SIGNERS=0xabc,0xdef (addresses, not keys) and THRESHOLD (how many must agree)
const signers = (process.env.SIGNERS || '').split(',').map((x) => x.trim()).filter(Boolean)
  .sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1));
const threshold = Number(process.env.THRESHOLD || signers.length);
if (!signers.length || signers.some((a) => !isAddress(a))) throw new Error('Set SIGNERS in keeper/.env: the address(es) your price signer shows (see LISEZMOI).');
console.log(`Deployer and owner: ${account.address} on chain ${CHAIN_ID}`);
console.log(`Price signers: ${signers.join(', ')} (${threshold} must agree)`);
let usdc = process.env.USDC || USDC_ELYSIUM;
if (process.env.MOCK_USDC) usdc = await deploy('MockUSDC');
const feed = await deploy('PriceFeed', [signers, BigInt(threshold)]);
// where the team's 1% goes: TREASURY in keeper/.env, or the deployer's own address
const treasury = process.env.TREASURY || account.address;
if (!isAddress(treasury)) throw new Error('TREASURY in keeper/.env is not an address.');
console.log(`Team fees go to: ${treasury}`);
const exchange = await deploy('OutcomeExchange', [usdc, feed, treasury]);
const parlay = await deploy('Parlay', [exchange]);
const block = Number(await pub.getBlockNumber());

mkdirSync(new URL('../deployments/', import.meta.url), { recursive: true });
// a new deployment keeps the file of the one it replaces, and lists its price feed so the signer keeps serving its markets
const before = existsSync(done) && !process.env.MOCK_USDC ? JSON.parse(readFileSync(done)) : null;
const version = 2; // the version of the contract code in this folder
if (before) {
  writeFileSync(new URL(`../deployments/${CHAIN_ID}-v${before.version || 1}.json`, import.meta.url), JSON.stringify(before, null, 2));
  console.log(`Kept the previous deployment as deployments/${CHAIN_ID}-v${before.version || 1}.json`);
}
const previousFeeds = before ? [before.feed, ...(before.previousFeeds || [])] : [];
const out = { chainId: CHAIN_ID, version, usdc, feed, exchange, parlay, owner: account.address, treasury, signers, threshold, block, previousFeeds };
writeFileSync(new URL(`../deployments/${CHAIN_ID}.json`, import.meta.url), JSON.stringify(out, null, 2));
console.log(`Wrote deployments/${CHAIN_ID}.json`);

// the app reads this file
const site = new URL('../site/', import.meta.url);
if (existsSync(site)) {
  const app = { ...out, signer: process.env.SIGNER_PATH || 'api/prices', rpc: RPC, hlApi: HL_API, name: CHAIN_ID === 99901 ? 'Elysium' : 'Local test chain', explorer: CHAIN_ID === 99901 ? 'https://elysium.kinetiq.xyz' : '' };
  writeFileSync(new URL('deployment.json', site), JSON.stringify(app, null, 2));
  console.log('Wrote site/deployment.json');
}
