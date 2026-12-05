// Deploys PriceFeed, OutcomeExchange and Parlay, then writes deployments/<chainId>.json
// (the app and the keeper both read it).
//   Elysium:  npm run deploy
//   Local:    RPC_URL=http://127.0.0.1:8545 CHAIN_ID=31337 MOCK_USDC=1 npm run deploy
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { clients, load, CHAIN_ID, RPC, HL_API } from './common.mjs';

const USDC_ELYSIUM = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65';
const { account, pub, wallet } = clients();

async function deploy(name, args = []) {
  const { abi, bytecode } = load(name);
  const hash = await wallet.deployContract({ abi, bytecode, args });
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== 'success') throw new Error(`${name} deployment failed`);
  console.log(`${name.padEnd(16)} ${rc.contractAddress}`);
  return rc.contractAddress;
}

console.log(`Deployer and keeper: ${account.address} on chain ${CHAIN_ID}`);
if (existsSync(new URL(`../deployments/${CHAIN_ID}.json`, import.meta.url)) && !process.env.FORCE) {
  console.log(`Already deployed (deployments/${CHAIN_ID}.json exists). Set FORCE=1 to deploy a fresh copy.`);
  process.exit(0);
}
for (let waited = false; (await pub.getBalance({ address: account.address })) === 0n; waited = true) {
  if (!waited) console.log(`\nThis wallet has no HYPE for gas yet.\nSend a little HYPE on Elysium to ${account.address}\nWaiting for it to arrive...`);
  await new Promise((r) => setTimeout(r, 8000));
}
let usdc = process.env.USDC || USDC_ELYSIUM;
if (process.env.MOCK_USDC) usdc = await deploy('MockUSDC');
const feed = await deploy('PriceFeed', [account.address]);
const exchange = await deploy('OutcomeExchange', [usdc, feed]);
const parlay = await deploy('Parlay', [exchange]);
const block = Number(await pub.getBlockNumber());

mkdirSync(new URL('../deployments/', import.meta.url), { recursive: true });
const out = { chainId: CHAIN_ID, usdc, feed, exchange, parlay, keeper: account.address, block };
writeFileSync(new URL(`../deployments/${CHAIN_ID}.json`, import.meta.url), JSON.stringify(out, null, 2));
console.log(`Wrote deployments/${CHAIN_ID}.json`);

// the app reads this file
const site = new URL('../site/', import.meta.url);
if (existsSync(site)) {
  const app = { ...out, rpc: RPC, hlApi: HL_API, name: CHAIN_ID === 99901 ? 'Elysium' : 'Local test chain', explorer: CHAIN_ID === 99901 ? 'https://elysium.kinetiq.xyz' : '' };
  writeFileSync(new URL('deployment.json', site), JSON.stringify(app, null, 2));
  console.log('Wrote site/deployment.json');
}
