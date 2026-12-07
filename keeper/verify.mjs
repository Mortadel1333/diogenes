// Publishes the source of the three deployed contracts on the Elysium explorer (Blockscout),
// with the exact compiler settings they were built with. Sends no transaction, needs no key.
//   node verify.mjs
import { readFileSync } from 'node:fs';
import { encodeAbiParameters } from 'viem';
import { deployment } from './common.mjs';

const API = process.env.VERIFY_URL || 'https://elysium.kinetiq.xyz/api/verify';
const dep = deployment();
const compiler = readFileSync(new URL('../verify/compiler.txt', import.meta.url), 'utf8').trim();
const enc = (types, values) => encodeAbiParameters(types.map((type) => ({ type })), values).slice(2);
const targets = [
  ['PriceFeed', dep.feed, enc(['address[]', 'uint256'], [dep.signers, BigInt(dep.threshold)])],
  ['OutcomeExchange', dep.exchange, enc(['address', 'address', 'address'], [dep.usdc, dep.feed, dep.treasury])],
  ['Parlay', dep.parlay, enc(['address'], [dep.exchange])],
];
const post = async (params) => {
  const r = await fetch(`${API}?module=contract&action=${params.action}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ module: 'contract', ...params }) });
  const t = await r.text();
  try { return JSON.parse(t); } catch { return { status: '0', result: `${r.status} ${t.slice(0, 200)}` }; }
};
let failed = 0;
for (const [name, address, args] of targets) {
  const sent = await post({ action: 'verifysourcecode', contractaddress: address, sourceCode: readFileSync(new URL(`../verify/${name}.json`, import.meta.url), 'utf8'), codeformat: 'solidity-standard-json-input', contractname: `src/${name}.sol:${name}`, compilerversion: compiler, constructorArguements: args, constructorArguments: args });
  if (sent.status !== '1' && !/already verified/i.test(String(sent.result))) { console.log(`${name}: refused: ${sent.message || ''} ${sent.result || ''}`); failed++; continue; }
  let state = String(sent.result);
  for (let i = 0; i < 20 && !/already verified/i.test(state); i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const s = await post({ action: 'checkverifystatus', guid: String(sent.result) });
    state = String(s.result);
    if (!/pending|queue/i.test(state)) break;
  }
  const ok = /pass|verified/i.test(state);
  if (!ok) failed++;
  console.log(`${name} ${address}: ${ok ? 'verified' : 'not verified: ' + state}`);
  console.log(`  https://elysium.kinetiq.xyz/address/${address}?tab=contract`);
}
process.exit(failed ? 1 : 0);
