// Creates the price-signing key and stores it straight in your Vercel project as the secret
// SIGNER_KEY. The key is generated in memory and sent to Vercel; it is never written to this
// disk and never shown. Only its public address is kept (signer-address.txt and keeper/.env).
//   node signer-key.mjs            create the key (refuses if one already exists)
//   node signer-key.mjs --replace  make a new key (see LISEZMOI: after deployment the contract
//                                  only accepts a new signer after a 2-day notice)
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const site = fileURLToPath(new URL('../site/', import.meta.url));
const envFile = new URL('.env', import.meta.url);
const replace = process.argv.includes('--replace');
const SITE_URL = (process.env.SITE_URL || 'https://diogenes-lemon.vercel.app').replace(/\/$/, '');
const vercel = (args, input) => spawnSync('npx', ['--yes', 'vercel@latest', ...args], { cwd: site, input, encoding: 'utf8', shell: true, stdio: [input == null ? 'inherit' : 'pipe', 'pipe', 'pipe'] });

if (!existsSync(new URL('../site/.vercel/project.json', import.meta.url))) {
  console.log('The site is not linked to Vercel yet. Run publish-vercel.bat once, then run this again.');
  process.exit(1);
}
const ls = vercel(['env', 'ls', 'production']);
if (ls.status !== 0) { console.log('Vercel did not answer. Run publish-vercel.bat once (it logs you in), then run this again.\n' + (ls.stderr || '')); process.exit(1); }
const exists = /\bSIGNER_KEY\b/.test(ls.stdout + ls.stderr);
// The listing key: a second secret, needed to get a market sheet signed. It keeps strangers from
// filling the exchange with markets you did not choose. It protects no funds, so a copy stays in keeper/.env.
function listKey() {
  let env = existsSync(envFile) ? readFileSync(envFile, 'utf8') : '';
  if (/\bLIST_KEY\b/.test(ls.stdout + ls.stderr) && /^LIST_KEY=.+$/m.test(env)) return;
  if (/\bLIST_KEY\b/.test(ls.stdout + ls.stderr)) vercel(['env', 'rm', 'LIST_KEY', 'production', '--yes']);
  const k = generatePrivateKey().slice(2, 42);
  let r = vercel(['env', 'add', 'LIST_KEY', 'production', '--sensitive'], k + '\n');
  if (r.status !== 0) r = vercel(['env', 'add', 'LIST_KEY', 'production'], k + '\n');
  if (r.status !== 0) { console.log('Vercel refused the listing key:\n' + (r.stderr || r.stdout)); process.exit(1); }
  env = /^LIST_KEY=.*$/m.test(env) ? env.replace(/^LIST_KEY=.*$/m, `LIST_KEY=${k}`) : env.replace(/\n?$/, `\nLIST_KEY=${k}\n`);
  writeFileSync(envFile, env);
  console.log('Listing key created (Vercel + keeper/.env).');
}
if (exists && !replace) {
  listKey();
  console.log('A signing key already exists on Vercel (SIGNER_KEY). It was not changed.');
  console.log('Its address is in signer-address.txt. To make a new one: node signer-key.mjs --replace');
  process.exit(0);
}
if (exists) { const rm = vercel(['env', 'rm', 'SIGNER_KEY', 'production', '--yes']); if (rm.status !== 0) { console.log('Could not remove the old key:\n' + rm.stderr); process.exit(1); } }

let key = generatePrivateKey();
const address = privateKeyToAccount(key).address;
let add = vercel(['env', 'add', 'SIGNER_KEY', 'production', '--sensitive'], key + '\n');
if (add.status !== 0) add = vercel(['env', 'add', 'SIGNER_KEY', 'production'], key + '\n');
key = null;
if (add.status !== 0) { console.log('Vercel refused the key:\n' + (add.stderr || add.stdout)); process.exit(1); }

writeFileSync(new URL('../signer-address.txt', import.meta.url), address + '\n'); // public address only
let env = existsSync(envFile) ? readFileSync(envFile, 'utf8') : '';
const set = (k, v) => { env = new RegExp(`^${k}=.*$`, 'm').test(env) ? env.replace(new RegExp(`^${k}=.*$`, 'm'), `${k}=${v}`) : env.replace(/\n?$/, `\n${k}=${v}\n`); };
set('SIGNERS', address); set('THRESHOLD', '1'); set('SIGNER_URL', `${SITE_URL}/api/prices`);
writeFileSync(envFile, env);

listKey();
console.log('\nThe signing key is stored on Vercel as a secret. It is not on this computer.');
console.log('Price signer address:  ' + address);
console.log('\nNext: publish-vercel.bat (so the site starts using the key), then 2-deploy.bat.\n');
