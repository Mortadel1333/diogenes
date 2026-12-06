// Runs the signer locally (tests, or self-hosting): node serve.mjs [port]
import { createServer } from 'node:http';
import handler from './prices.mjs';
const port = Number(process.argv[2] || process.env.PORT || 8787);
createServer((req, res) => (req.url.startsWith('/api/prices') ? handler(req, res) : (res.statusCode = 404, res.end()))).listen(port, () => console.log(`signer on ${port}`));
