#!/usr/bin/env bash
# End-to-end smoke against the compose stack: seed a bearer token, health, auth gate,
# tool list, write → read → search → links → query → file on disk, connection note, the index fill
# on worker threads (with SMOKE_EXPECT_INDEX_WORKERS=N), and a restart that starts from the index
# cache.
set -euo pipefail
# Must equal the server's PUBLIC_URL: the seeded token is bound to $BASE/mcp, and the bearer
# check compares it with the server's own resource URL (so not 127.0.0.1 here).
BASE="${BASE_URL:-http://localhost:3000}"
VAULT="${VAULT_PATH:-./vault-dev}"

echo "[0/10] seed bearer token into $VAULT/_brainstem/state.json"
TOKEN=$(node -e '
const fs=require("fs"),c=require("crypto"),f=process.argv[1];
const t=c.randomBytes(32).toString("base64url");
const d=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):{version:1,clients:{},pending:{},codes:{},tokens:{}};
d.tokens[c.createHash("sha256").update(t).digest("hex")]={kind:"access",familyId:"smoke",clientId:"https://claude.ai/oauth/smoke",clientName:"smoke",resource:process.argv[2],scope:"vault",expiresAt:Date.now()+3600000};
fs.mkdirSync(require("path").dirname(f),{recursive:true});fs.writeFileSync(f,JSON.stringify(d));console.log(t)' "$VAULT/_brainstem/state.json" "$BASE/mcp")

INSPECTOR=(npx -y @modelcontextprotocol/inspector --cli "$BASE/mcp" --header "Authorization: Bearer $TOKEN")

echo "[1/10] health"; curl -fsS "$BASE/health" | grep -q '"status":"ok"'

echo "[2/10] unauthenticated POST /mcp is rejected with 401"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/mcp" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')
[ "$CODE" = "401" ] || { echo "expected 401 for unauthenticated /mcp, got $CODE"; exit 1; }

echo "[3/10] tools/list has 30 vault tools"
COUNT=$("${INSPECTOR[@]}" --method tools/list | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).tools.filter(t=>t.name.startsWith("vault_")).length))')
[ "$COUNT" = "30" ] || { echo "expected 30 vault tools, got $COUNT"; exit 1; }

echo "[4/10] vault_write then vault_read"
"${INSPECTOR[@]}" --method tools/call --tool-name vault_write --tool-arg path=00-inbox/smoke.md --tool-arg content=$'---\ntype: smoke\n---\n# Smoke\n' >/dev/null
"${INSPECTOR[@]}" --method tools/call --tool-name vault_read --tool-arg path=00-inbox/smoke.md | grep -qE '"type":[[:space:]]*"smoke"'

echo "[5/10] vault_search finds the note"
"${INSPECTOR[@]}" --method tools/call --tool-name vault_search --tool-arg query=Smoke | grep -q '00-inbox/smoke.md'

echo "[6/10] vault_links on the smoke note"
"${INSPECTOR[@]}" --method tools/call --tool-name vault_links --tool-arg path=00-inbox/smoke.md | grep -q '00-inbox/smoke.md'

echo "[7/10] vault_query finds the smoke note"
"${INSPECTOR[@]}" --method tools/call --tool-name vault_query --tool-arg pathPrefix=00-inbox | grep -q '00-inbox/smoke.md'

echo "[8/10] file landed in $VAULT, connection note was written"
test -f "$VAULT/00-inbox/smoke.md"
test -f "$VAULT/_brainstem/connection.md"
test -f "$VAULT/_brainstem/instructions.md"

# Prints /health's vault.indexCache, or nothing when /health does not answer (no silent exit).
index_cache() {
  curl -fsS "$BASE/health" 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).vault.indexCache)}catch{}})' \
    || true
}

echo "[9/10] the index fill ran on worker threads"
# Only a start that filled the index from the disk (indexCache built) ran a pool: a stack whose
# cache already existed (used) read nothing. The fill also needs notes to read at start, so the
# stack's vault must hold some before `up` (CI seeds a few).
STATE=$(index_cache)
if [ -z "${SMOKE_EXPECT_INDEX_WORKERS:-}" ]; then
  echo "  skipped: SMOKE_EXPECT_INDEX_WORKERS is not set"
elif [ "$STATE" != "built" ]; then
  echo "  skipped: indexCache is '${STATE}', so no fill from the disk ran on this start"
else
  SEEN=$("${INSPECTOR[@]}" --method tools/call --tool-name brainstem_ping | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  const r=JSON.parse(s);const out=r.structuredContent??JSON.parse(r.content[0].text);
  console.log(JSON.stringify({workers:out.index.workers??null,total:out.index.total}))})')
  WANT="{\"used\":${SMOKE_EXPECT_INDEX_WORKERS},\"fellBack\":false}"
  GOT=$(node -e 'console.log(JSON.stringify(JSON.parse(process.argv[1]).workers))' "$SEEN")
  [ "$GOT" = "$WANT" ] || {
    echo "expected index.workers ${WANT}, brainstem_ping said ${SEEN}"
    exit 1
  }
fi

echo "[10/10] restart: the index comes from the cache"
# A first start says built; a stack this script already restarted once says used. Both are fine
# here (that a first start says built is pinned by tests/storage/local-cache-wiring.test.ts).
STATE=$(index_cache)
case "$STATE" in
  built | used) ;;
  *) echo "expected indexCache built or used before the restart, got '${STATE}'"; exit 1 ;;
esac
# The first save normally finishes before /health answers; wait for its file rather than assume it.
for _ in $(seq 1 60); do
  docker compose exec -T app sh -c 'ls /cache/*/index-v*.ndjson' >/dev/null 2>&1 && break
  sleep 0.5
done
docker compose exec -T app sh -c 'ls /cache/*/index-v*.ndjson' >/dev/null \
  || { echo "no index cache file in the cache volume"; exit 1; }
# Stopping saves the index on close, but leaves out a note modified within the cache's racy
# window (3 s, src/storage/local-cache.ts): wait until the note written above is older than that.
for _ in $(seq 1 30); do
  node -e 'process.exit(Date.now()-require("fs").statSync(process.argv[1]).mtimeMs>4000?0:1)' \
    "$VAULT/00-inbox/smoke.md" && break
  sleep 0.5
done
docker compose restart app >/dev/null
HEALTHY=no
for _ in $(seq 1 60); do
  if curl -fsS "$BASE/health" 2>/dev/null | grep -q '"status":"ok"'; then HEALTHY=yes; break; fi
  sleep 1
done
[ "$HEALTHY" = "yes" ] || { echo "the app did not answer /health within 60 s of the restart"; exit 1; }
STATE=$(index_cache)
[ "$STATE" = "used" ] || { echo "expected indexCache used after the restart, got '${STATE}'"; exit 1; }

echo "docker smoke OK"
