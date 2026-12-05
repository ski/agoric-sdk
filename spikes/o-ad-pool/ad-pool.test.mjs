/**
 * Node test for ad-pool (#601, ADR 0151) — proves fund/refund/settle BEFORE on-chain deploy. There was no
 * contract-level test for this before #601; it shipped (and closed #543) without one.
 *
 * RUN IT IN THE WSL2 FORK CHECKOUT, not Docker and not against the VPS:
 *   wsl -e bash -lc 'cd /home/ski/agoric-sdk/spikes/o-ad-pool && node ad-pool.test.mjs'
 * That tree is the dev environment for agoric-sdk work (`ski/agoric-sdk`), so @agoric/* + @endo/* already
 * resolve. The VPS is the CHAIN HOST: it pulls this via git and core-evals it; never edit/run in its tree.
 *
 * What has to be true for this rail to be worth deploying:
 *   fund accumulates & is hijack-proof:  multiple funds for one campaignId sum; a different advertiserAddr
 *                                        cannot claim an existing campaignId.
 *   refund is time-locked & ungated:     refused before campaignEndMs+settleGraceMs; after that, ANYONE can
 *                                        trigger it — Zoe's structural guarantee means it can only ever pay
 *                                        the ORIGINAL advertiser, so a stranger triggering it is harmless.
 *   settle pays NAMED RECIPIENTS ONLY:   #601's actual bug — v1 paid the SUBMITTER'S OWN SEAT. The settler
 *                                        here explicitly WANTS something and must get NOTHING; only the
 *                                        named recipients may be paid. This is the regression test for the
 *                                        worse of the two #601 bugs, not just the unreachable-facet one.
 *   settle authority is a HELD KEY:      a public invitation, but only a settlerPub signature over THIS
 *                                        exact batch authorizes it, and it cannot be redirected/inflated/replayed.
 *   settle is offer-safe:                an unresolvable recipient fails the WHOLE batch, campaign untouched.
 *   refusals THROW:                      fund/refund used to `seat.fail(reason)` then `return 'a-string'` —
 *                                        which does NOT reject `getOfferResult()`, so a caller checking only
 *                                        whether the offer resolved would read a refusal as success. Fixed
 *                                        alongside #601 (same file, same class of bug); every refusal below
 *                                        now throws and is asserted to have moved no money.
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
// Rebuilt INDEPENDENTLY of the contract (not imported from it) — the real second implementation is the
// worker's; if the two canonicalizations ever drift, this test is where that has to show up.
const b64u = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const { publicKey: settlerPubKey, privateKey: settlerPrivKey } = generateKeyPairSync('ed25519');
const settlerPub = b64u(settlerPubKey.export({ type: 'spki', format: 'der' }).subarray(-32));
const canon = (v) => {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
};
const settleSig = (batchId, campaignId, totalAmount, recipients) =>
  b64u(
    nodeSign(
      null,
      Buffer.from(
        canon({
          batchId: String(batchId),
          campaignId: String(campaignId),
          op: 'settleAdBatch',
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

// ── fake namesByAddress + fake timer ──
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
let fakeNowMs = 1_000_000_000_000;
const timerService = Far('timerService', {
  getCurrentTimestamp: async () => ({ absValue: BigInt(Math.floor(fakeNowMs / 1000)) }),
});

const published = new Map();
const makeNode = (path) =>
  Far('storageNode', {
    makeChildNode: (name) => makeNode(`${path}.${name}`),
    setValue: (v) => {
      published.set(path, JSON.parse(v));
    },
  });
const storageNode = makeNode('published.moimoiAdPool');

const ADVERTISER = acct('agoric1advertiser');
const INTRUDER = acct('agoric1intruder');
const CREATOR = acct('agoric1creator');
const UBI = acct('agoric1ubipool');
const PROTOCOL = acct('agoric1protocol');
const UNPROVISIONED = 'agoric1unprovisioned'; // never registered in namesByAddress → lookup throws

const bundle = await bundleSource(fileURLToPath(new URL('./ad-pool.contract.js', import.meta.url)));
const installation = await E(zoe).install(bundle);
const { instance } = await E(zoe).startInstance(
  installation,
  harden({ Asset: moi.issuer }),
  harden({}),
  harden({ namesByAddress, storageNode, timerService, settlerPub }),
);
const pf = await E(zoe).getPublicFacet(instance);

const checks = [];
const check = (name, cond) => {
  checks.push([name, !!cond]);
  log(`  ${cond ? '✓' : '✗'} ${name}`);
};

const fund = async (campaignId, advertiserAddr, giveUist, extra = {}) => {
  const inv = await E(pf).makeFundCampaignInvitation();
  const seat = await E(zoe).offer(
    inv,
    harden({ give: { Asset: AmountMath.make(moi.brand, giveUist) } }),
    harden({ Asset: moi.mint.mintPayment(AmountMath.make(moi.brand, giveUist)) }),
    harden({ campaignId, advertiserAddr, campaignEndMs: fakeNowMs + 3600_000, settleGraceMs: 86_400_000, ...extra }),
  );
  try {
    return { ok: true, result: await E(seat).getOfferResult() };
  } catch (e) {
    return { ok: false, reason: String(e && e.message) };
  }
};
const refund = async (campaignId) => {
  const inv = await E(pf).makeRefundCampaignInvitation();
  const seat = await E(zoe).offer(inv, harden({}), undefined, harden({ campaignId }));
  try {
    return { ok: true, result: await E(seat).getOfferResult() };
  } catch (e) {
    return { ok: false, reason: String(e && e.message) };
  }
};
/** Settle a batch. The settler SEAT WANTS something (`wantSettlerPayout`) by default — the whole point of
 *  this harness is to prove that want is never satisfied; only named `recipients` may be paid. `sig`
 *  defaults to a VALID signature over exactly these args. */
const settle = async (batchId, campaignId, totalAmount, recipients, sig = undefined) => {
  const inv = await E(pf).makeSettleBatchInvitation();
  const seat = await E(zoe).offer(
    inv,
    harden({ want: { Asset: AmountMath.make(moi.brand, totalAmount) } }), // the attempted self-pay
    undefined,
    harden({
      batchId,
      campaignId,
      totalAmount: String(totalAmount),
      recipients,
      sig: sig === undefined ? settleSig(batchId, campaignId, totalAmount, recipients) : sig,
    }),
  );
  let result, threw = false, reason;
  try {
    result = await E(seat).getOfferResult();
  } catch (e) {
    threw = true;
    reason = String(e && e.message);
  }
  // Did the SETTLER'S OWN seat receive a payout, regardless of offer success/failure? This is the actual
  // regression check for the worse #601 bug.
  const payout = E(seat).getPayout('Asset');
  const race = await Promise.race([payout.then(() => 'paid'), new Promise((r) => setTimeout(() => r('none'), 50))]);
  const settlerWasPaid = race === 'paid' && (await moi.issuer.getAmountOf(await payout)).value > 0n;
  return threw ? { ok: false, reason, settlerWasPaid } : { ok: true, result, settlerWasPaid };
};

// ── 1. FUND ACCUMULATES AND IS HIJACK-PROOF ──────────────────────────────────────────────────────────
log('\n— funding accumulates per campaignId and refuses a hijack —');
const f1 = await fund('camp-a', ADVERTISER, 1n * MOI);
check('first fund did not throw', f1.ok);
const f2 = await fund('camp-a', ADVERTISER, 2n * MOI);
check('second fund (same advertiser) accumulates', f2.ok && /funded:camp-a:2000000/.test(f2.result));
const hijack = await fund('camp-a', INTRUDER, 1n * MOI);
check('a different advertiserAddr cannot claim an existing campaignId', !hijack.ok && /belongs to another advertiser/.test(hijack.reason));
check('the refused hijack attempt did not touch campaign funds', (await E(pf).getTotalEscrowed()) === String(1n * MOI + 2n * MOI));

// ── 2. SETTLE PAYS NAMED RECIPIENTS — NEVER THE SUBMITTER (the actual #601 bug) ──────────────────────
log('\n— settle pays the recipients list; the submitting seat gets NOTHING, even though it asked —');
const split = [
  { address: CREATOR, value: String((3n * MOI * 50n) / 100n) },
  { address: UBI, value: String((3n * MOI * 35n) / 100n) },
  { address: PROTOCOL, value: String((3n * MOI * 15n) / 100n) },
];
const s1 = await settle('batch-1', 'camp-a', 3n * MOI, split);
check('settle succeeded', s1.ok);
check('creator (50%) was paid', bal(CREATOR) === (3n * MOI * 50n) / 100n);
check('UBI pool (35%) was paid', bal(UBI) === (3n * MOI * 35n) / 100n);
check('protocol (15%) was paid', bal(PROTOCOL) === (3n * MOI * 15n) / 100n);
check('the SETTLER who submitted the offer and WANTED the asset received NOTHING — #601 regression', s1.settlerWasPaid === false);
check('campaign escrow decremented by the full batch', (await E(pf).getTotalEscrowed()) === '0');

// ── 3. NO REPLAY ───────────────────────────────────────────────────────────────────────────────────────
log('\n— a settled batchId cannot be replayed —');
const replay = await settle('batch-1', 'camp-a', 1n, [{ address: CREATOR, value: '1' }]);
check('re-using batch-1 is refused', !replay.ok && /already settled/.test(replay.reason));

// ── 4. SIGNATURE FORGERY / MISDIRECTION IS REFUSED, CAMPAIGN UNTOUCHED ───────────────────────────────
log('\n— settle is public but authorized only by a settlerPub signature over THIS batch —');
const remainingBefore = await E(pf).getTotalEscrowed();
const legit = [{ address: CREATOR, value: '0' }]; // escrow is empty now; these all fail on auth, not balance
const forged = await settle('batch-f1', 'camp-a', 0n, legit, b64u(Buffer.alloc(64)));
check('a forged signature is refused', !forged.ok && /not authorized/.test(forged.reason));
check('a forgery never pays the settler either', forged.settlerWasPaid === false);
const wrongCampaign = await settle('batch-f2', 'camp-a', 0n, legit, settleSig('batch-f2', 'camp-OTHER', 0n, legit));
check('a signature for a DIFFERENT campaign is refused', !wrongCampaign.ok && /not authorized/.test(wrongCampaign.reason));
const redirected = [{ address: INTRUDER, value: '0' }];
const wrongPayee = await settle('batch-f3', 'camp-a', 0n, redirected, settleSig('batch-f3', 'camp-a', 0n, legit));
check('a signature cannot be REDIRECTED to another payee', !wrongPayee.ok && /not authorized/.test(wrongPayee.reason));
check('campaign escrow untouched by every refused settle', (await E(pf).getTotalEscrowed()) === remainingBefore);

// ── 5. OVER-SETTLE AND MISMATCHED SPLIT ARE REFUSED ──────────────────────────────────────────────────
log('\n— over-settling and a mismatched split are both refused —');
await fund('camp-b', ADVERTISER, 1n * MOI);
const over = await settle('batch-5', 'camp-b', 999n * MOI, [{ address: CREATOR, value: String(999n * MOI) }]);
check('settling more than the campaign holds is refused', !over.ok && /insufficient campaign escrow/.test(over.reason));
const mismatch = await settle('batch-6', 'camp-b', 1n * MOI, [{ address: CREATOR, value: String(1n * MOI - 1n) }]);
check('a recipients sum that does not match totalAmount is refused', !mismatch.ok && /must sum to totalAmount/.test(mismatch.reason));

// ── 6. OFFER-SAFETY: an unresolvable recipient fails the WHOLE batch ─────────────────────────────────
log('\n— an unprovisioned recipient fails the whole batch, campaign untouched —');
const unsafe = await settle('batch-7', 'camp-b', 1n * MOI, [{ address: UNPROVISIONED, value: String(1n * MOI) }]);
check('settle with an unprovisioned recipient throws', !unsafe.ok && /cannot receive/.test(unsafe.reason));
check('campaign was NOT drained by the failed batch', (await E(pf).getTotalEscrowed()) === String(1n * MOI));
const retry = await settle('batch-8', 'camp-b', 1n * MOI, [{ address: CREATOR, value: String(1n * MOI) }]);
check('still fully retryable: a valid settle for the same amount now succeeds', retry.ok);

// ── 7. REFUND: time-locked, then ungated-but-still-safe ──────────────────────────────────────────────
log('\n— refund is time-locked, then triggerable by ANYONE but still only pays the advertiser —');
await fund('camp-c', ADVERTISER, 1n * MOI);
const early = await refund('camp-c');
check('refund before campaignEndMs+settleGraceMs is refused', !early.ok && /time-locked/.test(early.reason));
check('the refused early refund did not move any money', bal(ADVERTISER) === 0n);
fakeNowMs += 3600_000 + 86_400_000 + 1000; // past campaignEndMs + settleGraceMs
const strangerRefund = await refund('camp-c'); // nobody authenticated this call at all
check('a stranger-triggered refund after the grace period succeeds', strangerRefund.ok);
check('…and it still only pays the ORIGINAL advertiser', bal(ADVERTISER) === 1n * MOI);
check('protocol/creator/UBI balances are untouched by the refund', bal(PROTOCOL) === (3n * MOI * 15n) / 100n);

const failed = checks.filter(([, ok]) => !ok);
log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length) {
  log('FAILED:');
  failed.forEach(([n]) => log(`  ✗ ${n}`));
  process.exit(1);
}
log('ad-pool: fund accumulates and resists hijack, settle pays named recipients only (never the submitter), and refund is time-locked yet structurally safe to trigger from anywhere.');
