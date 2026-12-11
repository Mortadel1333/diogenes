#!/bin/sh
# Bundles the public API into single files Vercel runs as /api/<name> (no install step on the site).
cd "$(dirname "$0")" && for n in markets quote mcp leaderboard share card; do
  printf "module.exports = require('./$n.mjs').default;\n" > entry-$n.js
  npx --yes esbuild entry-$n.js --bundle --platform=node --format=cjs --target=node18 --loader:.wasm=binary --loader:.ttf=binary --outfile="${1:-../site/api}/$n.js" --log-level=error
  rm -f entry-$n.js
done
