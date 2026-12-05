/**
 * Node test for attention-pool (#594, ADR 0170) — proves the shared-pool-seat + batched-settle shape
 * BEFORE on-chain deploy.
 *
 * RUN IT IN THE WSL2 FORK CHECKOUT, not Docker and not against the VPS:
 *   wsl -e bash -lc 'cd /home/ski/agoric-sdk/spikes/ah-attention-pool && node attention-pool.test.mjs'
 * That tree is the dev environment for agoric-sdk work (`ski/agoric-sdk`), so @agoric/* + @endo/*
 * already resolve at matching versions — the thing the retired Docker image was only ever standing in
 * for. The VPS is the CHAIN HOST: it pulls this via git and core-evals it; never edit/run in its tree.
 *
 * What has to be true for this rail to be worth building:
 *   deposit is immediate & ungated:  many payers can each fund the SAME poolId; balances accumulate.
 *   deposit needs no settle poll:    the depositor's own offer result proves it landed — no recipient
 *                                     balance to watch.
 *   settle pays the real split:      one settle call pays every {address,value} recipient, decrementing
 *                                     the pool by exactly totalAmount.
 *   settle is offer-safe:            an unresolvable recipient fails the WHOLE batch, and nothing is
 *                                     taken from the pool when that happens (still fully retryable).
 *   no over-settle:                  settling more than the pool holds is refused outright (no clamping —
 *                                     unlike generate-escrow's ceiling, there is no single payer to refund
 *                                     the difference to here, so an over-ask must be a hard refusal).
 *   no replay:                       settling the same batchId twice throws, and the pool is not drained
 *                                     twice.
 *   recipients must balance:         a recipients list that doesn't sum to totalAmount is refused.
 *   settle authority is a HELD KEY:  settle is a PUBLIC invitation, so anyone may BROADCAST it (the
 *                                     submitter only sponsors gas), but only a `settlerPub` signature over
 *                                     THIS exact batch authorizes it — and a captured signature can't be
 *                                     redirected to another pool/total/recipient set, nor replayed (#599).
 */
import '@agoric/zoe/tools/prepare-test-env.js';
import { E, Far } from '@endo/far';
import bundleSource from '@endo/bundle-source';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, sign as nodeSign } from 'node:crypto';
import { makeIssuerKit, AmountMath } from '@agoric/ertp';
import { makeZoeKitForTest } from '@agoric/zoe/tools/setup-zoe.js';

const log = (...a) => console.log(...a);
const MOI = 1_000_000n;

// ── the settler's key: an Ed25519 keypair standing in for the platform agent key the worker holds ──
// The signed bytes are rebuilt here INDEPENDENTLY of the contract (not imported from it), because the real
// second implementation is the worker's in `routes/attention-pool.ts` — if those two canonicalizations can
// ever drift, this test is where that has to show up. (Same discipline as generate-escrow.test.mjs.)
const b64u = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const { publicKey: settlerPubKey, privateKey: settlerPrivKey } = generateKeyPairSync('ed25519');
const settlerPub = b64u(settlerPubKey.export({ type: 'spki', format: 'der' }).subarray(-32));
const canon = (v) => {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
};
const settleSig = (batchId, poolId, totalAmount, recipients) =>
  b64u(
    nodeSign(
      null,
      Buffer.from(
        canon({
          batchId: String(batchId),
          op: 'settleAttentionBatch',
          poolId: String(poolId),
          recipients: recipients.map((r) => ({ address: String(r.address), value: String(r.value) })),
          totalAmount: String(totalAmount),
        }),
        'utf8',
      ),
      settlerPrivKey,
    ),
  );

const { zoeService: zoe } = makeZoeKitForTest();
const moi = makeIssuerKit('MOI');

// ── fake namesByAddress: <address> → depositFacet, each backed by a real purse ──
const facets = new Map();
const purses = new Map();
const acct = (address) => {
  const p = moi.issuer.makeEmptyPurse();
  purses.set(address, p);
  facets.set(address, p.getDepositFacet());
  return address;
};
const bal = (address) => purses.get(address).getCurrentAmount().value;
const namesByAddress = Far('namesByAddress', {
  lookup: async (address, key) => {
    if (key !== 'depositFacet') throw Error(`unexpected key ${key}`);
    if (!facets.has(address)) throw Error(`no account ${address}`);
    return facets.get(address);
  },
});

// ── fake chainStorage: record the projection so the OUTCOME can be asserted where it really lives ──
const published = new Map();
const makeNode = (path) =>
  Far('storageNode', {
    makeChildNode: (name) => makeNode(`${path}.${name}`),
    setValue: (v) => {
      published.set(path, JSON.parse(v));
    },
  });
const storageNode = makeNode('published.moimoiAttention');

const CREATOR = acct('agoric1creator');
const PROTOCOL = acct('agoric1protocol');
const UNPROVISIONED = 'agoric1unprovisioned'; // never registered in namesByAddress → lookup throws

// Bundled from the spike's OWN directory (not @agoric/zoe/src/contracts) — the contract is self-contained
// (no relative SDK imports), exactly like `o-ad-pool`, so it needs no placement inside the SDK source tree.
// This is also precisely what `deploy-attention-pool-vps.sh` bundles, so test and deploy share one source.
const bundle = await bundleSource(fileURLToPath(new URL('./attention-pool.contract.js', import.meta.url)));
const installation = await E(zoe).install(bundle);
const { instance } = await E(zoe).startInstance(
  installation,
  harden({ Asset: moi.issuer }),
  harden({}),
  harden({ namesByAddress, storageNode, settlerPub }),
);
const pf = await E(zoe).getPublicFacet(instance);

const checks = [];
const check = (name, cond) => {
  checks.push([name, !!cond]);
  log(`  ${cond ? '✓' : '✗'} ${name}`);
};

/** Deposit `giveUist` into `poolId`. Returns the seat + whether the offer threw. */
const deposit = async (poolId, giveUist) => {
  const inv = await E(pf).makeDepositInvitation();
  const seat = await E(zoe).offer(
    inv,
    harden({ give: { Asset: AmountMath.make(moi.brand, giveUist) } }),
    harden({ Asset: moi.mint.mintPayment(AmountMath.make(moi.brand, giveUist)) }),
    harden({ poolId }),
  );
  let threw = false;
  let result;
  try {
    result = await E(seat).getOfferResult();
  } catch {
    threw = true;
  }
  return { seat, threw, result };
};
/** Settle a batch. `sig` defaults to a VALID signature over exactly these args; pass one explicitly to
 *  forge/mismatch it. */
const settle = async (batchId, poolId, totalAmount, recipients, sig = undefined) => {
  const inv = await E(pf).makeSettleBatchInvitation();
  const seat = await E(zoe).offer(
    inv,
    harden({}),
    undefined,
    harden({
      batchId,
      poolId,
      totalAmount: String(totalAmount),
      recipients,
      sig: sig === undefined ? settleSig(batchId, poolId, totalAmount, recipients) : sig,
    }),
  );
  try {
    return { ok: true, result: await E(seat).getOfferResult() };
  } catch (e) {
    return { ok: false, reason: String(e && e.message) };
  }
};

// ── 1. DEPOSIT ACCUMULATES: many payers, one poolId ──────────────────────────────────────────────────
log('\n— deposits accumulate per poolId, ungated —');
const d1 = await deposit('tip:creator-a', 1n * MOI);
check('first deposit did not throw', !d1.threw);
check('deposit result is a plain scalar (survives offer result)', d1.result === `deposited:tip:creator-a:${1n * MOI}`);
const d2 = await deposit('tip:creator-a', 2n * MOI);
check('second (different payer, same pool) deposit did not throw', !d2.threw);
check('pool balance is the sum of both deposits', (await E(pf).getPoolBalance('tip:creator-a')) === String(3n * MOI));
check('depositor was NOT asked to wait on a recipient balance — the offer result alone proved it landed', !d1.threw && !d2.threw);

// ── 2. SETTLE PAYS THE REAL SPLIT ─────────────────────────────────────────────────────────────────────
log('\n— settle pays every recipient and decrements the pool —');
const s1 = await settle('batch-1', 'tip:creator-a', 3n * MOI, [
  { address: CREATOR, value: String((3n * MOI * 97n) / 100n) },
  { address: PROTOCOL, value: String((3n * MOI * 3n) / 100n) },
]);
check('settle succeeded', s1.ok);
check('creator was paid the net share', bal(CREATOR) === (3n * MOI * 97n) / 100n);
check('protocol was paid the cut', bal(PROTOCOL) === (3n * MOI * 3n) / 100n);
check('pool is drained to zero', (await E(pf).getPoolBalance('tip:creator-a')) === '0');
const proj = published.get('published.moimoiAttention.tip:creator-a');
check('projection reflects the drained pool', proj?.remainingUist === '0');

// ── 3. NO REPLAY ───────────────────────────────────────────────────────────────────────────────────────
log('\n— a settled batchId cannot be replayed —');
await deposit('tip:creator-a', 1n * MOI); // refill so a replay attempt isn't ALSO rejected for insufficiency
const replay = await settle('batch-1', 'tip:creator-a', 1n * MOI, [{ address: CREATOR, value: String(1n * MOI) }]);
check('re-using batch-1 is refused', !replay.ok && /already settled/.test(replay.reason));
check('the refill is untouched by the refused replay', (await E(pf).getPoolBalance('tip:creator-a')) === String(1n * MOI));

// ── 4. NO OVER-SETTLE: unlike a single-payer ceiling, this is a hard refusal (no refund target) ────────
log('\n— settling more than the pool holds is refused, not clamped —');
const over = await settle('batch-2', 'tip:creator-a', 999n * MOI, [{ address: CREATOR, value: String(999n * MOI) }]);
check('over-ask settle is refused', !over.ok && /insufficient pool balance/.test(over.reason));
check('pool untouched by the refused over-ask', (await E(pf).getPoolBalance('tip:creator-a')) === String(1n * MOI));

// ── 5. RECIPIENTS MUST SUM TO totalAmount ─────────────────────────────────────────────────────────────
log('\n— a mismatched recipients split is refused —');
const mismatch = await settle('batch-3', 'tip:creator-a', 1n * MOI, [{ address: CREATOR, value: String(1n * MOI - 1n) }]);
check('mismatched sum is refused', !mismatch.ok && /must sum to totalAmount/.test(mismatch.reason));

// ── 6. OFFER-SAFETY: an unresolvable recipient fails the WHOLE batch, nothing taken ─────────────────────
log('\n— an unprovisioned recipient fails the whole batch, pool untouched —');
const unsafe = await settle('batch-4', 'tip:creator-a', 1n * MOI, [{ address: UNPROVISIONED, value: String(1n * MOI) }]);
check('settle with an unprovisioned recipient throws', !unsafe.ok && /cannot receive/.test(unsafe.reason));
check('pool was NOT drained by the failed batch', (await E(pf).getPoolBalance('tip:creator-a')) === String(1n * MOI));
check('still fully retryable: a valid settle for the same amount now succeeds', (await settle('batch-5', 'tip:creator-a', 1n * MOI, [{ address: CREATOR, value: String(1n * MOI) }])).ok);

// ── 7. SETTLE AUTHORITY IS A HELD KEY, PRESENTED PER-INTENT (#599) ───────────────────────────────────
// The v1 bug: settle lived on `creatorFacet`, which the core-eval swallowed into the promise space — so
// nothing online could EVER pay a creator. It is now public + signature-gated. These checks prove that
// making it reachable did NOT make it forgeable, and that every refusal leaves the money where it was.
log('\n— settle is public but authorized only by a settlerPub signature over THIS batch —');
await deposit('tip:creator-h', 2n * MOI);
const legit = [{ address: CREATOR, value: String(2n * MOI) }];

check('settle IS reachable on publicFacet (the whole point of #599)', typeof pf.makeSettleBatchInvitation === 'function');

const forged = await settle('batch-f1', 'tip:creator-h', 2n * MOI, legit, b64u(Buffer.alloc(64)));
check('a forged signature is refused', !forged.ok && /not authorized/.test(forged.reason));
const missing = await settle('batch-f2', 'tip:creator-h', 2n * MOI, legit, '');
check('a missing signature is refused', !missing.ok && /not authorized/.test(missing.reason));

// A signature is bound to the batch id, the pool, the total AND the recipient split — so a captured one
// cannot be re-aimed at a different pool, inflated, or redirected to another payee.
const wrongBatch = await settle('batch-f3', 'tip:creator-h', 2n * MOI, legit, settleSig('batch-OTHER', 'tip:creator-h', 2n * MOI, legit));
check('a signature for a DIFFERENT batchId is refused', !wrongBatch.ok && /not authorized/.test(wrongBatch.reason));
const wrongPool = await settle('batch-f4', 'tip:creator-h', 2n * MOI, legit, settleSig('batch-f4', 'tip:creator-a', 2n * MOI, legit));
check('a signature for a DIFFERENT pool is refused', !wrongPool.ok && /not authorized/.test(wrongPool.reason));
const wrongTotal = await settle('batch-f5', 'tip:creator-h', 2n * MOI, legit, settleSig('batch-f5', 'tip:creator-h', 1n * MOI, legit));
check('a signature for a DIFFERENT total is refused', !wrongTotal.ok && /not authorized/.test(wrongTotal.reason));
const redirected = [{ address: PROTOCOL, value: String(2n * MOI) }];
const wrongPayee = await settle('batch-f6', 'tip:creator-h', 2n * MOI, redirected, settleSig('batch-f6', 'tip:creator-h', 2n * MOI, legit));
check('a signature cannot be REDIRECTED to another payee', !wrongPayee.ok && /not authorized/.test(wrongPayee.reason));

check('money is STILL in the pool after every refused settle', (await E(pf).getPoolBalance('tip:creator-h')) === String(2n * MOI));
const protoBefore = bal(PROTOCOL);
check('the redirect target was never paid', protoBefore === (3n * MOI * 3n) / 100n);

const good = await settle('batch-f7', 'tip:creator-h', 2n * MOI, legit);
check('a correctly-signed settle succeeds', good.ok);
check('and it actually paid the creator', (await E(pf).getPoolBalance('tip:creator-h')) === '0');

// ── 8. SEPARATE POOLS DON'T LEAK INTO EACH OTHER ──────────────────────────────────────────────────────
log('\n— pools are independent —');
await deposit('read:post-x', 5n * MOI);
check('a second poolId starts at its own balance, unaffected by pool one', (await E(pf).getPoolBalance('read:post-x')) === String(5n * MOI));
check('pool one is untouched by pool two existing', (await E(pf).getPoolBalance('tip:creator-a')) === '0');

const failed = checks.filter(([, ok]) => !ok);
log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length) {
  log('FAILED:');
  failed.forEach(([n]) => log(`  ✗ ${n}`));
  process.exit(1);
}
log('attention-pool: many small deposits, one offer-safe batched settle — no stranger-balance poll needed to confirm a deposit.');
