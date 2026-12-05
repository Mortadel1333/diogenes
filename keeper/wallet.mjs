// Creates the keeper wallet on this machine if there is none yet, and prints its address.
// The private key is written to keeper/.env and never leaves this computer.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
const f = new URL('.env', import.meta.url);
let key = existsSync(f) ? (readFileSync(f, 'utf8').match(/^KEEPER_KEY=(0x[0-9a-fA-F]{64})/m) || [])[1] : null;
if (!key) {
  key = generatePrivateKey();
  writeFileSync(f, `# Keeper wallet. Keep this file private: never share it, never commit it.\nKEEPER_KEY=${key}\n`);
  console.log('A new keeper wallet was created. Its key is in keeper/.env (make a backup of that file).');
}
const address = privateKeyToAccount(key).address;
writeFileSync(new URL('../keeper-address.txt', import.meta.url), address + '\n'); // public address only
console.log('\nKeeper address:  ' + address + '\n');
