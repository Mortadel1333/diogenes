#!/bin/sh
# Bundles the public API into single files Vercel runs as /api/markets, /api/quote and /api/mcp (no install step on the site).
cd "$(dirname "$0")" && for n in markets quote mcp; do
  printf "module.exports = require('./$n.mjs').default;\n" > entry-$n.js
  npx --yes esbuild entry-$n.js --bundle --platform=node --format=cjs --target=node18 --outfile="${1:-../site/api}/$n.js" --log-level=error
  rm -f entry-$n.js
done
