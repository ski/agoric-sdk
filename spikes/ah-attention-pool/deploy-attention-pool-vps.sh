#!/usr/bin/env bash
# ADR 0170 (#593/#598) — deploy the Zoe Attention Pool contract onto the IONOS VPS chain as user `moimoi`.
set -u
export PATH=/usr/local/go/bin:/home/moimoi/agoric-sdk/bin:$PATH
AGD=/home/moimoi/agoric-sdk/bin/agd
S=/home/moimoi/agoric-sdk
CSW=$S/packages/cosmic-swingset
AP=$S/spikes/ah-attention-pool
mkdir -p /tmp/attention-coreeval
BUNDLE=/tmp/attention-coreeval/attention-pool-bundle.json
NODE=tcp://localhost:26657
COMMON="--from bootstrap --keyring-backend=test --home=t1/bootstrap --chain-id=agoriclocal --node=$NODE -y -o json"
GAS="--gas auto --gas-adjustment 1.6"

latestProp() {
  $AGD query gov proposals --node=$NODE -o json 2>/dev/null | python3 -c "import sys,json
try:
 d=json.load(sys.stdin); ps=d.get('proposals',d)
 print(max((int(p.get('id',p.get('proposal_id',0))) for p in ps), default=0))
except Exception: print(0)"
}

echo '=== bundle attention-pool.contract.js ==='
cd "$AP" || exit 1
node -e "import('@endo/init').then(()=>import('@endo/bundle-source')).then(async({default:bs})=>{const fs=await import('node:fs');const b=await bs('./attention-pool.contract.js');fs.writeFileSync('$BUNDLE',JSON.stringify(b));console.log('b1-'+b.endoZipBase64Sha512);})"
BUNDLE_ID="b1-$(python3 -c "import json;print(json.load(open('$BUNDLE'))['endoZipBase64Sha512'])")"
echo "=== bundle id: $BUNDLE_ID ==="

echo '=== install attention-pool bundle ==='
cd "$CSW" || exit 1
$AGD tx swingset install-bundle "@$BUNDLE" $COMMON --gas 120000000 >/dev/null 2>&1; sleep 10

echo '=== patch start-attention-pool.js with bundleId ==='
cp "$AP/deploy/start-attention-pool.js" /tmp/attention-coreeval/start-attention-pool.js
python3 -c "
p='/tmp/attention-coreeval/start-attention-pool.js'
s=open(p).read().replace('__BUNDLE_ID__', '$BUNDLE_ID')
open(p,'w').write(s)
"

echo '=== submit core-eval + vote yes ==='
$AGD tx gov submit-proposal swingset-core-eval "$AP/deploy/attention-pool-permit.json" /tmp/attention-coreeval/start-attention-pool.js \
  --title=attention-pool --description=attention-pool --deposit=10000000umoi $COMMON $GAS >/dev/null 2>&1; sleep 7
PID=$(latestProp); echo "  proposal $PID — voting yes"
$AGD tx gov vote "$PID" yes $COMMON $GAS >/dev/null 2>&1
echo '  waiting ~50s for the voting period…'; sleep 50
echo "  proposal $PID status: $($AGD query gov proposal "$PID" --node=$NODE -o json 2>/dev/null | python3 -c "import sys,json;d=json.load(sys.stdin);p=d.get('proposal',d);print(p.get('status'))" 2>/dev/null)"

echo '=== verify ==='
echo -n "moimoiAttentionPoolMeta: "; $AGD query vstorage data published.moimoiAttentionPoolMeta --node=$NODE -o json 2>/dev/null | head -c 200; echo
