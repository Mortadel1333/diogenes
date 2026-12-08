import { readFileSync, existsSync } from 'node:fs';
import { createPublicClient, createWalletClient, http, defineChain } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const here = new URL('.', import.meta.url);
export const load = (name) => JSON.parse(readFileSync(new URL(`../abi/${name}.json`, here)));

// .env next to this file: KEY=value per line. The key never leaves this machine.
const envFile = new URL('.env', here);
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_0-9]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
  }
}

export const RPC = process.env.RPC_URL || 'https://rpc.elysium.kinetiq.xyz';
export const HL_API = process.env.HL_API || 'https://api.hyperliquid.xyz/info';
export const CHAIN_ID = Number(process.env.CHAIN_ID || 99901);
export const chain = defineChain({
  id: CHAIN_ID,
  name: CHAIN_ID === 99901 ? 'Elysium' : 'Local',
  nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});

export const SIGNER_URL = process.env.SIGNER_URL || ''; // e.g. https://your-site.vercel.app/api/prices

// signed prices from the signer service, ready for PriceFeed.post / withPrices
export async function signed(query) {
  if (!SIGNER_URL) throw new Error('Set SIGNER_URL in keeper/.env (your site address + /api/prices).');
  const r = await fetch(`${SIGNER_URL}?${query}${OLD ? `&feed=${deployment().feed}` : ''}`);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `signer ${r.status}`);
  return j;
}
// signatures ordered by signer address, as the contract expects
export const packSigs = (sigs) => '0x' + [...sigs].sort((a, b) => (a.signer.toLowerCase() < b.signer.toLowerCase() ? -1 : 1)).map((x) => x.sig.slice(2)).join('');

export function clients() {
  const key = process.env.KEEPER_KEY;
  if (!key) throw new Error('Set KEEPER_KEY in keeper/.env (the wallet that deploys and lists markets, 0x...).');
  const account = privateKeyToAccount(key.startsWith('0x') ? key : '0x' + key);
  return {
    account,
    pub: createPublicClient({ chain, transport: http(RPC) }),
    wallet: createWalletClient({ account, chain, transport: http(RPC) }),
  };
}

// DEPLOYMENT=99901-v1 points the tools at an earlier deployment, to settle its last markets
const OLD = process.env.DEPLOYMENT || '';
export function deployment() {
  const f = new URL(`../deployments/${OLD || CHAIN_ID}.json`, here);
  if (!existsSync(f)) throw new Error(`No deployments/${CHAIN_ID}.json yet. Run: npm run deploy`);
  return JSON.parse(readFileSync(f));
}

export async function hl(body) {
  const r = await fetch(HL_API, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`Hyperliquid API ${r.status}`);
  return r.json();
}
