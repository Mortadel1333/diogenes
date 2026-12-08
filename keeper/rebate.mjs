// Fee rebate for $DIOGENES holders.
// Every trade pays a 2% fee: 1% to the vault, 1% to the team's treasury. This tool gives the team's 1% back
// to traders who hold at least THRESHOLD tokens when it runs.
//   node rebate.mjs          shows who would be refunded, and how much. Sends nothing.
//   node rebate.mjs --pay    collects the team's fees, then sends the refunds in USDC from the treasury wallet.
// It remembers the last block it paid up to in rebates-<chain>.json, so no trade is refunded twice.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { parseAbi, parseAbiItem, formatUnits, getAddress } from 'viem';
import { clients, deployment, load, CHAIN_ID } from './common.mjs';

const TOKEN = process.env.TOKEN || '0x68b66A7914f684D9B15f783931E92d7c2146388A';
const THRESHOLD = BigInt(process.env.THRESHOLD || 1_000_000); // whole tokens
const MIN_PAY = BigInt(process.env.MIN_PAY || 10_000); // refunds under 0.01 USDC are not sent
const pay = process.argv.includes('--pay');

const exAbi = load('OutcomeExchange').abi;
const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function decimals() view returns (uint8)', 'function transfer(address,uint256) returns (bool)']);
const tradeEv = parseAbiItem('event Trade(uint32 indexed id, address indexed user, bool buy, bool yes, uint256 shares, uint256 usdc, uint256 fee)');
const openedEv = parseAbiItem('event Opened(uint256 indexed ticket, address indexed owner, uint256 stake, uint256 shares)');
const rolledEv = parseAbiItem('event Rolled(uint256 indexed ticket, uint8 leg, uint256 payout, uint256 shares)');
const cashedEv = parseAbiItem('event Cashed(uint256 indexed ticket, uint8 leg, uint256 cash)');
const lostEv = parseAbiItem('event Lost(uint256 indexed ticket, uint8 leg)');

const c = clients(), dep = deployment();
const stateFile = new URL(`./rebates-${CHAIN_ID}.json`, import.meta.url);
const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile)) : { paidTo: dep.block - 1, runs: [] };

// the public RPC limits how many blocks one log query may span: start wide, halve on refusal
async function logs(address, events, from, to) {
  const out = [];
  let span = 200_000n, a = BigInt(from);
  while (a <= to) {
    const b = a + span - 1n > to ? to : a + span - 1n;
    try {
      out.push(...(await c.pub.getLogs({ address, events, fromBlock: a, toBlock: b })));
      a = b + 1n;
    } catch (e) {
      if (span <= 500n) throw e;
      span /= 2n;
    }
  }
  return out;
}

const from = state.paidTo + 1;
// an interrupted --pay run is finished on the same blocks, so nobody is paid twice or for a different total
const head = state.pending ? BigInt(state.pending.to) : (await c.pub.getBlockNumber()) - 2n; // leave the last blocks alone
const already = new Set(state.pending ? state.pending.refunds.map((r) => r.to) : []);
if (BigInt(from) > head) { console.log('Nothing new since the last run.'); process.exit(0); }

const trades = await logs(dep.exchange, [tradeEv], from, head);
// parlay tickets trade through the Parlay contract: give those fees to the ticket's owner
const parlay = dep.parlay.toLowerCase();
const owners = new Map(), byTx = new Map();
for (const l of await logs(dep.parlay, [openedEv], dep.block, head)) owners.set(l.args.ticket, l.args.owner);
for (const l of await logs(dep.parlay, [openedEv, rolledEv, cashedEv, lostEv], from, head)) byTx.set(l.transactionHash, l.args.ticket);

const paid = new Map(); // trader -> team fee paid, in USDC units
let unknown = 0n;
for (const l of trades) {
  const team = l.args.fee / 2n; // same rounding as the contract: fee * 1% / 2%
  let who = l.args.user;
  if (who.toLowerCase() === parlay) {
    who = owners.get(byTx.get(l.transactionHash));
    if (!who) { unknown += team; continue; }
  }
  who = getAddress(who);
  paid.set(who, (paid.get(who) || 0n) + team);
}

const decimals = await c.pub.readContract({ address: TOKEN, abi: erc20, functionName: 'decimals' });
const need = THRESHOLD * 10n ** BigInt(decimals);
const rows = [];
for (const [who, fee] of paid) {
  const bal = await c.pub.readContract({ address: TOKEN, abi: erc20, functionName: 'balanceOf', args: [who] });
  rows.push({ who, fee, bal, ok: bal >= need && fee >= MIN_PAY });
}
rows.sort((a, b) => (a.fee < b.fee ? 1 : -1));

const u = (x) => formatUnits(x, 6);
console.log(`Blocks ${from} to ${head}: ${trades.length} trades, ${rows.length} traders.`);
console.log(`Refund rule: hold at least ${THRESHOLD.toLocaleString('en-US')} tokens when this runs.\n`);
for (const r of rows) console.log(`${r.who}  team fee ${u(r.fee).padStart(10)} USDC  holds ${Number(formatUnits(r.bal, decimals)).toLocaleString('en-US', { maximumFractionDigits: 0 }).padStart(13)}  ${already.has(r.who) ? 'already sent' : r.ok ? 'REFUND' : r.bal >= need ? 'under 0.01 USDC, not sent' : 'not eligible'}`);
if (unknown) console.log(`\n${u(unknown)} USDC of parlay fees could not be matched to a ticket owner and are left out.`);
const due = rows.filter((r) => r.ok && !already.has(r.who)), total = due.reduce((s, r) => s + r.fee, 0n);
console.log(`\nTo refund: ${u(total)} USDC to ${due.length} wallet(s).`);

if (!pay) { console.log('\nNothing was sent. Run again with --pay to send the refunds.'); process.exit(0); }
const save = () => writeFileSync(stateFile, JSON.stringify(state, null, 2));
const close = () => { if (state.pending) state.runs.push(state.pending); delete state.pending; state.paidTo = Number(head); save(); };
if (!due.length) { close(); console.log('Nobody to refund this time.'); process.exit(0); }

const send = async (address, abi, functionName, args) => {
  const hash = await c.wallet.writeContract({ address, abi, functionName, args });
  const rc = await c.pub.waitForTransactionReceipt({ hash });
  if (rc.status !== 'success') throw new Error(`${functionName} reverted (${hash})`);
  return hash;
};
if (c.account.address.toLowerCase() === dep.treasury.toLowerCase()) {
  const pending = await c.pub.readContract({ address: dep.exchange, abi: exAbi, functionName: 'teamFees' }).catch(() => 0n);
  if (pending > 0n) { await send(dep.exchange, exAbi, 'collectTeamFees', []); console.log(`Collected ${u(pending)} USDC of team fees.`); }
}
const have = await c.pub.readContract({ address: dep.usdc, abi: erc20, functionName: 'balanceOf', args: [c.account.address] });
if (have < total) { console.log(`This wallet holds ${u(have)} USDC, the refunds need ${u(total)}. Nothing was sent.`); process.exit(1); }

state.pending = state.pending || { at: new Date().toISOString(), from, to: Number(head), refunds: [] };
save();
for (const r of due) {
  const hash = await send(dep.usdc, erc20, 'transfer', [r.who, r.fee]);
  state.pending.refunds.push({ to: r.who, usdc: u(r.fee), tx: hash });
  save(); // written after every transfer: if this stops halfway, the next run carries on where it stopped
  console.log(`${r.who}  ${u(r.fee)} USDC  ${hash}`);
}
close();
console.log(`\nDone: ${u(total)} USDC refunded to ${due.length} wallet(s). Record kept in rebates-${CHAIN_ID}.json.`);
