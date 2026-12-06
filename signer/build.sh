#!/bin/sh
# Bundles the signer into one file Vercel runs as /api/prices (no install step on the site).
cd "$(dirname "$0")" && npx --yes esbuild vercel-entry.js --bundle --platform=node --format=cjs --target=node18 --outfile="${1:-../site/api/prices.js}"
