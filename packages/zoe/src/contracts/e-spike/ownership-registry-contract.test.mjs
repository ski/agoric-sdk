/**
 * Real-Zoe proof for the ownership-registry CONTRACT (one rung above the plain-Node logic test): install +
 * start in @agoric/zoe, drive the public facet with WebCrypto-signed ops, advance a manual chain timer, and
 * read the published chainStorage projection. Proves the contract SHAPE + the timer/chainStorage wiring in
 * the Agoric runtime. (Ed25519 `verify` is injected as a WebCrypto fn here; a live deploy bundles pure-JS.)
 *
 * Run inside the coordinated Agoric SDK image so @agoric/* + @endo/* resolve at matching versions.
 */
import '@agoric/zoe/tools/prepare-test-env.js';
import { E, Far } from '@endo/far';
import bundleSource from '@endo/bundle-source';
import { createRequire } from 'node:module';
import { makeZoeKitForTest } from '@agoric/zoe/tools/setup-zoe.js';
import buildManualTimer from '@agoric/zoe/tools/manualTimer.js';

const require = createRequire(import.meta.url);
const { zoeService: zoe } = makeZoeKitForTest();

// ── injected Ed25519 verify (WebCrypto; on-chain this is a bundled pure-JS impl) ──
const te = new TextEncoder();
const b64u = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = (s) => new Uint8Array(Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
// NB: no verifier injected — the contract uses its BUNDLED noble Ed25519 (the deploy path). The test still
// SIGNS with WebCrypto (as the passkey client does), so this proves WebCrypto-sign → noble-verify in Zoe.
const canon = (v) => Array.isArray(v) ? '[' + v.map(canon).join(',') + ']'
  : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}'
  : JSON.stringify(v);
const genKey = async () => {
  const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  return { kp, pub: b64u(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))) };
};
const sign = async (key, accountId, seq, op, args) =>
  b64u(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, key.kp.privateKey, te.encode(canon({ accountId, seq, op, args })))));

// ── mock chainStorage (captures the published projection by path) + a manual chain timer ──
const published = new Map();
const makeNode = (path) => Far('storageNode', {
  makeChildNode: (name) => makeNode(`${path}.${name}`),
  setValue: (v) => published.set(path, v),
});
const storageNode = makeNode('published.moimoi.ownership');
const timer = buildManualTimer(() => {});

const bundle = await bundleSource(require.resolve('./ownership-registry-contract.js'));
const installation = await E(zoe).install(bundle);
const { instance } = await E(zoe).startInstance(installation, harden({}), harden({}), harden({ timerService: timer, storageNode }));
const pf = await E(zoe).getPublicFacet(instance);

let passed = 0;
const ok = (cond, label) => { if (!cond) throw Error('FAIL: ' + label); console.log('  ✓', label); passed++; };
const seqOf = async (id) => (await E(pf).getState({ accountId: id }))?.seq ?? 0;

const ACC = 'acct:alice';
const alice = await genKey();

// register (self-signed)
let r = await E(pf).register({ accountId: ACC, ownerPub: alice.pub, sig: await sign(alice, ACC, 0, 'register', { ownerPub: alice.pub }) });
ok(r.ok && r.state.owner === alice.pub, 'contract: owner registers (self-signed) in real Zoe');
ok(JSON.parse(published.get('published.moimoi.ownership.acct_alice')).owner === alice.pub, 'contract: state published to chainStorage');

// guardians
const g1 = await genKey(), g2 = await genKey(), g3 = await genKey();
const gpubs = [g1.pub, g2.pub, g3.pub];
r = await E(pf).setGuardians({ accountId: ACC, guardians: gpubs, threshold: 2, by: alice.pub, sig: await sign(alice, ACC, await seqOf(ACC), 'setGuardians', { guardians: gpubs, threshold: 2 }) });
ok(r.ok && r.state.threshold === 2, 'contract: owner sets a 2-of-3 guardian set');
const proj = JSON.parse(published.get('published.moimoi.ownership.acct_alice'));
ok(!('guardians' in proj) && proj.guardianCount === 3 && typeof proj.guardiansCommit === 'string', 'contract: published projection redacts guardian PUBKEYS — commitment + count + threshold only (privacy Phase 2)');

// timelocked transfer using the CHAIN TIMER
const bob = await genKey();
r = await E(pf).proposeTransfer({ accountId: ACC, to: bob.pub, delayMs: 5_000, by: alice.pub, sig: await sign(alice, ACC, await seqOf(ACC), 'proposeTransfer', { to: bob.pub, delayMs: 5_000 }) });
ok(r.ok && r.state.pending?.to === bob.pub, 'contract: owner proposes a timelocked transfer (finalizeAt from the chain timer)');
ok(!(await E(pf).finalizeTransfer({ accountId: ACC })).ok, 'contract: cannot finalize before the timer advances');
await E(timer).advanceBy(6_000n);
r = await E(pf).finalizeTransfer({ accountId: ACC });
ok(r.ok && r.state.owner === bob.pub, 'contract: transfer finalizes after the chain timer passes the timelock');

// hand back, then guardian recovery undoes a thief's pending transfer
r = await E(pf).rotateByOwner({ accountId: ACC, newOwner: alice.pub, by: bob.pub, sig: await sign(bob, ACC, await seqOf(ACC), 'rotateByOwner', { newOwner: alice.pub, capsCommit: null }) });
ok(r.ok && r.state.owner === alice.pub, 'contract: owner-initiated rotation');
const thief = await genKey();
await E(pf).proposeTransfer({ accountId: ACC, to: thief.pub, delayMs: 100_000, by: alice.pub, sig: await sign(alice, ACC, await seqOf(ACC), 'proposeTransfer', { to: thief.pub, delayMs: 100_000 }) });
const fresh = await genKey();
const seqNow = await seqOf(ACC);
r = await E(pf).rotateViaGuardians({ accountId: ACC, newOwner: fresh.pub, approvals: [
  { pub: g1.pub, sig: await sign(g1, ACC, seqNow, 'rotateViaGuardians', { newOwner: fresh.pub }) },
  { pub: g3.pub, sig: await sign(g3, ACC, seqNow, 'rotateViaGuardians', { newOwner: fresh.pub }) },
] });
ok(r.ok && r.state.owner === fresh.pub && r.state.pending === null, 'contract: 2-of-3 guardian recovery rotates the key AND clears the thief’s transfer');

// a forged signature is rejected by the contract
ok(!(await E(pf).rotateByOwner({ accountId: ACC, newOwner: thief.pub, by: fresh.pub, sig: 'AAAA' })).ok, 'contract: a forged signature is rejected');

// OFF-CHAIN WRITE PATH: drive register through the governance INVITATION + offerArgs (as a smart wallet does)
const ACC2 = 'acct:viaInvitation';
const owner2 = await genKey();
const inv = await E(pf).makeGovernanceInvitation();
const seat = await E(zoe).offer(inv, harden({}), undefined, harden({ op: 'register', accountId: ACC2, ownerPub: owner2.pub, sig: await sign(owner2, ACC2, 0, 'register', { ownerPub: owner2.pub }) }));
const offerResult = await E(seat).getOfferResult();
ok(offerResult.ok && offerResult.state.owner === owner2.pub, 'contract: register via governance INVITATION (the off-chain write path)');

// the ON-CHAIN transport format: a single JSON-string `payload` (avoids smallcaps field-escaping)
const ACC3 = 'acct:viaPayload';
const owner3 = await genKey();
const payload = JSON.stringify({ op: 'register', accountId: ACC3, ownerPub: owner3.pub, sig: await sign(owner3, ACC3, 0, 'register', { ownerPub: owner3.pub }) });
const seat3 = await E(zoe).offer(await E(pf).makeGovernanceInvitation(), harden({}), undefined, harden({ payload }));
const res3 = await E(seat3).getOfferResult();
ok(res3.ok && res3.state.owner === owner3.pub, 'contract: register via JSON-string payload (the on-chain transport)');

console.log(`\nownership-registry-contract (real Zoe): ${passed}/${passed} checks passed`);
