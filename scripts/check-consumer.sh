#!/bin/bash
# Install the packed tarball into an empty project, as a host would, then:
# type-check every provider the README names, and run the smoke test.
# SMOKE_GATEWAY_KEY set: the smoke also runs on real models.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
[ -n "${KEEP:-}" ] && echo "keeping $work" || trap 'rm -rf "$work"' EXIT
cd "$root"
bun run build >/dev/null
tarball="$(npm pack --silent --pack-destination "$work" | tail -1)"
cp scripts/consumer/providers.ts scripts/consumer/smoke.ts "$work/"
cd "$work"
cat > package.json <<'JSON'
{ "name": "consumer", "private": true, "type": "module" }
JSON
cat > tsconfig.json <<'JSON'
{ "compilerOptions": { "target": "ES2023", "module": "NodeNext", "moduleResolution": "NodeNext", "strict": true, "noEmit": true, "skipLibCheck": true, "types": ["node"] }, "files": ["providers.ts", "smoke.ts"] }
JSON
npm install --silent --no-audit --no-fund "./$tarball" @mastra/core ai @electric-sql/pglite@^0.5.10 @electric-sql/pglite-pgvector@^0.0.11 \
  @ai-sdk/anthropic @ai-sdk/openai @ai-sdk/amazon-bedrock @openrouter/ai-sdk-provider typescript @types/node >/dev/null
npx tsc -p tsconfig.json
echo "consumer types ok: Anthropic, OpenAI, Bedrock, OpenRouter, AI Gateway, router ids and the local embedder"
node --experimental-strip-types --no-warnings smoke.ts
