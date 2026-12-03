/**
 * Node test for generate-escrow (#266) — proves the held-open-seat escrow BEFORE on-chain deploy. Runs in the
 * coordinated Agoric image so @agoric/* + @endo/* resolve at matching versions.
 *
 * What has to be true for the escrow to be worth building:
 *   escrow holds:        escrow 1 IST → the protocol is paid NOTHING and the payer gets NOTHING back yet.
 *   settle at cost:      settle 0.30 → protocol +0.30 and the payer is refunded 0.70 on the SAME exit, with no
 *                        second signed transaction. This is what lets the escrow be a CEILING.
 *   refund:              exit with no reassignment → the payer's full 1 IST comes home, protocol unpaid.
 *   settle is gated:     a bad/absent signature throws AND leaves the money still escrowed (still refundable).
 *   no over-charge:      settling more than was escrowed charges only what was escrowed.
 *   no replay:           settling or refunding the same job twice throws (a captured signature is spent).
 *   refund is ungated:   a stranger's refund still pays the ORIGINAL payer — Zoe's structural guarantee.
 *
 * The settle message bytes are rebuilt here INDEPENDENTLY of the contract (not imported from it), because the
 * real second implementation is the worker's in src/api.ts — if the two canonicalizations can drift, this test
 * is where that has to show up.
 */
import '@agoric/zoe/tools/prepare-test-env.js';
import { E, Far } from '@endo/far';
import bundleSource from '@endo/bundle-source';
import { createRequire } from 'node:module';
import { generateKeyPairSync, sign as nodeSign } from 'node:crypto';
import { makeIssuerKit, AmountMath } from '@agoric/ertp';
import { makeZoeKitForTest } from '@agoric/zoe/tools/setup-zoe.js';

const log = (...a) => console.log(...a);
const require = createRequire(import.meta.url);
const IST = 1_000_000n;

const { zoeService: zoe } = makeZoeKitForTest();
const ist = makeIssuerKit('IST');

// ── the settler's key: an Ed25519 keypair standing in for the platform agent key the worker holds ──
const b64u = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const { publicKey: settlerPubKey, privateKey: settlerPrivKey } = generateKeyPairSync('ed25519');
const settlerPub = b64u(settlerPubKey.export({ type: 'spki', format: 'der' }).subarray(-32));
const canon = (v) => {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
};
const settleSig = (jobId, value) =>
  b64u(nodeSign(null, Buffer.from(canon({ jobId: String(jobId), op: 'settleGeneration', value: String(value) }), 'utf8'), settlerPrivKey));

// ── fake namesByAddress: <address> → depositFacet, each backed by a real purse ──
const facets = new Map();
const purses = new Map();
const acct = (address) => {
  const p = ist.issuer.makeEmptyPurse();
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
const makeNode = (path) => Far('storageNode', {
  makeChildNode: (name) => makeNode(`${path}.${name}`),
  setValue: (v) => { published.set(path, JSON.parse(v)); },
});
const storageNode = makeNode('published.moimoiGenerate');

const PROTOCOL = acct('agoric1protocol');

const bundle = await bundleSource(require.resolve('@agoric/zoe/src/contracts/generate-escrow.js'));
const installation = await E(zoe).install(bundle);
const { instance } = await E(zoe).startInstance(
  installation,
  harden({ Price: ist.issuer }),
  harden({}),
  harden({ namesByAddress, storageNode, protocolAddress: PROTOCOL, settlerPub }),
);
const pf = await E(zoe).getPublicFacet(instance);

const checks = [];
const check = (name, cond) => { checks.push([name, !!cond]); log(`  ${cond ? '✓' : '✗'} ${name}`); };

/** Escrow `giveUist` for `jobId`; the returned seat stays OPEN by design. */
const escrow = async (jobId, giveUist) => {
  const inv = await E(pf).makeEscrowInvitation();
  const seat = await E(zoe).offer(
    inv,
    harden({ give: { Price: AmountMath.make(ist.brand, giveUist) } }),
    harden({ Price: ist.mint.mintPayment(AmountMath.make(ist.brand, giveUist)) }),
    harden({ jobId }),
  );
  let threw = false;
  try { await E(seat).getOfferResult(); } catch { threw = true; }
  return { seat, threw };
};
const settle = async (jobId, value, sig = undefined) => {
  const inv = await E(pf).makeSettleInvitation();
  const seat = await E(zoe).offer(inv, harden({}), undefined, harden({ jobId, settleValue: String(value), sig: sig === undefined ? settleSig(jobId, value) : sig }));
  try { return { ok: true, result: await E(seat).getOfferResult() }; } catch (e) { return { ok: false, reason: String(e && e.message) }; }
};
const refund = async (jobId) => {
  const inv = await E(pf).makeRefundInvitation();
  const seat = await E(zoe).offer(inv, harden({}), undefined, harden({ jobId }));
  try { return { ok: true, result: await E(seat).getOfferResult() }; } catch (e) { return { ok: false, reason: String(e && e.message) }; }
};
/** Has this seat paid out yet? An OPEN escrow must not have — that is the whole invariant. */
const settled = async (seat) => {
  const payout = E(seat).getPayout('Price');
  const race = await Promise.race([payout.then(() => 'paid'), new Promise((r) => setTimeout(() => r('pending'), 50))]);
  return race === 'paid';
};
const payoutOf = async (seat) => (await E(ist.issuer).getAmountOf(await E(seat).getPayout('Price'))).value;

// ── 1. ESCROW HOLDS: nobody is paid, nothing comes back, the money is accounted for ──────────────────
log('\n— escrow holds the money open —');
const a = await escrow('job-a', 1n * IST);
check('escrow offer did not throw', !a.threw);
check('protocol has NOT been paid', bal(PROTOCOL) === 0n);
check('payer has NOT been refunded (seat still open)', !(await settled(a.seat)));
check('escrowedFor reports the held amount', (await E(pf).escrowedFor('job-a')) === '1000000');
check("projection says 'escrowed'", published.get('published.moimoiGenerate.jobs.job-a')?.status === 'escrowed');

// ── 2. A BAD SIGNATURE CANNOT SETTLE — and must not consume the escrow ───────────────────────────────
log('\n— settle is gated by the settler signature —');
const forged = await settle('job-a', 300_000n, b64u(Buffer.alloc(64)));
check('forged signature is refused', !forged.ok && /not authorized/.test(forged.reason));
const missing = await settle('job-a', 300_000n, '');
check('empty signature is refused', !missing.ok && /not authorized/.test(missing.reason));
const wrongAmount = await settle('job-a', 900_000n, settleSig('job-a', 300_000n));
check('a signature for a DIFFERENT amount is refused', !wrongAmount.ok && /not authorized/.test(wrongAmount.reason));
const wrongJob = await settle('job-a', 300_000n, settleSig('job-zzz', 300_000n));
check('a signature for a DIFFERENT job is refused', !wrongJob.ok && /not authorized/.test(wrongJob.reason));
check('money is STILL escrowed after a refused settle', (await E(pf).escrowedFor('job-a')) === '1000000');
check('protocol still unpaid after a refused settle', bal(PROTOCOL) === 0n);

// ── 3. SETTLE AT THE MEASURED COST: the escrow was a CEILING, the remainder comes home ───────────────
log('\n— settle charges the measured cost and refunds the rest on the same exit —');
const s = await settle('job-a', 300_000n);
check('settle succeeded', s.ok);
check('settle reports what it charged', s.result === '300000');
check('protocol was paid EXACTLY the measured cost', bal(PROTOCOL) === 300_000n);
check('payer got the unspent remainder back', (await payoutOf(a.seat)) === 700_000n);
check('escrow is closed', (await E(pf).escrowedFor('job-a')) === '0');
const pa = published.get('published.moimoiGenerate.jobs.job-a');
check("projection says 'settled' with both legs", pa?.status === 'settled' && pa?.settledUist === '300000' && pa?.refundedUist === '700000');

// ── 4. NO REPLAY: the same signed settle cannot be spent twice ───────────────────────────────────────
log('\n— a spent settle cannot be replayed —');
const again = await settle('job-a', 300_000n);
check('re-settling the same job throws', !again.ok && /no open escrow/.test(again.reason));
const lateRefund = await refund('job-a');
check('refunding an already-settled job throws', !lateRefund.ok && /no open escrow/.test(lateRefund.reason));
check('protocol was not paid twice', bal(PROTOCOL) === 300_000n);

// ── 5. REFUND: the failure path #266 exists for — no reassignment, no second signature ───────────────
log('\n— refund returns the whole escrow to the payer —');
const b = await escrow('job-b', 1n * IST);
const r = await refund('job-b');
check('refund succeeded', r.ok);
check('payer got the FULL escrow back', (await payoutOf(b.seat)) === 1_000_000n);
check('protocol was paid nothing by the refund', bal(PROTOCOL) === 300_000n);
check("projection says 'refunded'", published.get('published.moimoiGenerate.jobs.job-b')?.status === 'refunded');

// ── 6. NO OVER-CHARGE: a mis-measured cost cannot exceed the escrow ──────────────────────────────────
log('\n— settling above the escrow charges only what was escrowed —');
const cSeat = await escrow('job-c', 500_000n);
const over = await settle('job-c', 900_000n);
check('settle succeeded (clamped, not refused)', over.ok);
check('only the escrowed amount was charged', over.result === '500000' && bal(PROTOCOL) === 800_000n);
check('payer got nothing back (all of it was owed)', (await payoutOf(cSeat.seat)) === 0n);

// ── 7. REFUND IS UNGATED AND STILL SAFE: a stranger's refund pays the ORIGINAL payer ─────────────────
log('\n— a stranger can refund; the money can only go home —');
const d = await escrow('job-d', 250_000n);
const strangerRefund = await refund('job-d'); // no signature, no authority presented at all
check('stranger-triggered refund succeeded', strangerRefund.ok);
check('the ORIGINAL payer received it', (await payoutOf(d.seat)) === 250_000n);
check('protocol balance untouched by it', bal(PROTOCOL) === 800_000n);

// ── 8. duplicate escrow for one jobId is refused (and refunds) ───────────────────────────────────────
log('\n— one job, one escrow —');
const e1 = await escrow('job-e', 100_000n);
const e2 = await escrow('job-e', 100_000n);
check('the second escrow for the same jobId throws', e2.threw);
check('the duplicate payer was refunded in full', (await payoutOf(e2.seat)) === 100_000n);
check('the FIRST escrow is untouched', (await E(pf).escrowedFor('job-e')) === '100000');
await refund('job-e');
check('and it is still refundable', (await payoutOf(e1.seat)) === 100_000n);

const failed = checks.filter(([, ok]) => !ok);
log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length) { log('FAILED:'); failed.forEach(([n]) => log(`  ✗ ${n}`)); process.exit(1); }
log('generate-escrow: offer safety holds — settle charges the measured cost, refund brings it all home.');
