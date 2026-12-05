#!/usr/bin/env bash
# ADR 0151 (#543/#601) — deploy the Zoe Ad Pool Escrow contract onto the IONOS VPS chain as user `moimoi`.
#
# Required env:
#   MOIMOI_SETTLER_PUB  b64url Ed25519 pub whose signature authorizes a batch settle — the worker's platform
#                       agent key (derived from PLATFORM_AGENT_SEED). Fixed at deploy; rotating it is a
#                       re-deploy, on purpose.
set -u

# v1 shipped a pool whose settle could never be invoked, AND whose settle (once reachable) would have paid
# the submitter's own seat rather than named recipients (#601). Refuse to repeat either: no settler key, no
# deploy. (Same guard deploy-generate-escrow-vps.sh and deploy-attention-pool-vps.sh carry.)
[ -z "${MOIMOI_SETTLER_PUB:-}" ] && { echo 'MOIMOI_SETTLER_PUB not set — refusing to deploy a pool nothing can settle'; exit 1; }
echo "  settler pub: $MOIMOI_SETTLER_PUB"
export PATH=/usr/local/go/bin:/home/moimoi/agoric-sdk/bin:$PATH
AGD=/home/moimoi/agoric-sdk/bin/agd
S=/home/moimoi/agoric-sdk
CSW=$S/packages/cosmic-swingset
AP=$S/spikes/o-ad-pool
mkdir -p /tmp/ad-coreeval
BUNDLE=/tmp/ad-coreeval/ad-pool-bundle.json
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

echo '=== bundle ad-pool.contract.js ==='
cd "$AP" || exit 1
node -e "import('@endo/init').then(()=>import('@endo/bundle-source')).then(async({default:bs})=>{const fs=await import('node:fs');const b=await bs('./ad-pool.contract.js');fs.writeFileSync('$BUNDLE',JSON.stringify(b));console.log('b1-'+b.endoZipBase64Sha512);})"
BUNDLE_ID="b1-$(python3 -c "import json;print(json.load(open('$BUNDLE'))['endoZipBase64Sha512'])")"
echo "=== bundle id: $BUNDLE_ID ==="

echo '=== install ad-pool bundle ==='
cd "$CSW" || exit 1
$AGD tx swingset install-bundle "@$BUNDLE" $COMMON --gas 120000000 >/dev/null 2>&1; sleep 10

echo '=== patch start-ad-pool.js with bundleId + settlerPub ==='
cp "$AP/deploy/start-ad-pool.js" /tmp/ad-coreeval/start-ad-pool.js
python3 -c "
p='/tmp/ad-coreeval/start-ad-pool.js'
s=open(p).read().replace('__BUNDLE_ID__', '$BUNDLE_ID').replace('__SETTLER_PUB__', '$MOIMOI_SETTLER_PUB')
assert '__BUNDLE_ID__' not in s and '__SETTLER_PUB__' not in s, 'placeholder left unsubstituted'
open(p,'w').write(s)
"

echo '=== submit core-eval + vote yes ==='
$AGD tx gov submit-proposal swingset-core-eval "$AP/deploy/ad-pool-permit.json" /tmp/ad-coreeval/start-ad-pool.js \
  --title=ad-pool --description=ad-pool --deposit=10000000umoi $COMMON $GAS >/dev/null 2>&1; sleep 7
PID=$(latestProp); echo "  proposal $PID — voting yes"
$AGD tx gov vote "$PID" yes $COMMON $GAS >/dev/null 2>&1
echo '  waiting ~50s for the 45s voting period…'; sleep 50
echo "  proposal $PID status: $($AGD query gov proposal "$PID" --node=$NODE -o json 2>/dev/null | python3 -c "import sys,json;d=json.load(sys.stdin);p=d.get('proposal',d);print(p.get('status'))" 2>/dev/null)"

echo '=== verify ==='
echo -n "moimoiAdPoolMeta: "; $AGD query vstorage data published.moimoiAdPoolMeta --node=$NODE -o json 2>/dev/null | head -c 220; echo
echo -n "moimoiAdPool: "; $AGD query vstorage data published.moimoiAdPool --node=$NODE -o json 2>/dev/null | head -c 160; echo
# The point of the `instance: {produce}` permit — if this is empty, the relay cannot resolve the contract
# by name and settle will not work (the v1 failure mode).
echo -n "agoricNames.instance.adPool: "
$AGD query vstorage data published.agoricNames.instance --node=$NODE -o json 2>/dev/null | python3 -c "
import sys,json
try:
  outer=json.loads(json.load(sys.stdin)['value']); cap=json.loads(outer['values'][-1])
  body=cap['body'][1:] if cap['body'].startswith('#') else cap['body']
  entries=json.loads(body)
  names=[e[0] for e in entries]
  print('REGISTERED' if 'adPool' in names else 'MISSING — relay cannot resolve it')
except Exception as e: print('unreadable:', e)"
