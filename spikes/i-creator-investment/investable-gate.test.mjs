/**
 * Real-Zoe proof for the INVESTABLE-CAP seam (ADR 0032 §8). The income-share contract is the membrane: it opens
 * the market iff the creator's signed `investable` cap verifies IN-VAT (bundled tweetnacl, the same canonical
 * bytes src/signed-cap.ts signs) — exactly as loan-registry's originateFromOffer verifies a borrow mandate.
 *
 *   honest cap → invest opens · forged/tampered cap → invest refused (bad sig / not rooted) · creator-signed
 *   revoke → market closes (new investment refused) while redeem stays open (the perpetual NAV floor).
 *
 *   docker run --rm --entrypoint node \
 *     -v "<repo>/spikes/i-creator-investment:/usr/src/agoric-sdk/packages/zoe/src/contracts/i-spike" \
 *     -w /usr/src/agoric-sdk/packages/zoe/src/contracts/i-spike ghcr.io/agoric/agoric-sdk:dev investable-gate.test.mjs
 */
import '@agoric/zoe/tools/prepare-test-env.js';
import { E, Far } from '@endo/far';
import bundleSource from '@endo/bundle-source';
import { createRequire } from 'node:module';
import { makeIssuerKit, AmountMath } from '@agoric/ertp';
import { makeZoeKitForTest } from '@agoric/zoe/tools/setup-zoe.js';

const require = createRequire(import.meta.url);
const log = (...a) => console.log(...a);
let pass = 0, fail = 0;
const ok = (cond, label) => { if (cond) { pass++; log('  ✓', label); } else { fail++; log('  ✗', label); } };

// ── sign an investable cap exactly as src/signed-cap.ts would (WebCrypto Ed25519; verified in-vat by tweetnacl) ──
const te = new TextEncoder();
const b64u = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const canon = (v) => Array.isArray(v) ? '[' + v.map(canon).join(',') + ']' : (v && typeof v === 'object') ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}' : JSON.stringify(v);
const genKey = async () => { const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']); return { kp, pub: b64u(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))) }; };
const capStr = (c) => canon({ aud: c.aud, can: [...c.can], exp: c.exp, iss: c.iss, nonce: c.nonce, prt: c.prt, sub: c.sub });
const sha = async (s) => b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode(s))));
const signCap = async (kp, claims) => { const msg = capStr(claims); const sig = b64u(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, kp.privateKey, te.encode(msg)))); return { claims, sig, id: await sha(msg + sig) }; };
const signRevoke = async (kp, capId) => b64u(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, kp.privateKey, te.encode(canon({ cap: capId, op: 'revokeMarket' })))));
const investableCap = (k) => signCap(k.kp, { iss: k.pub, aud: k.pub, sub: `market:${k.pub}`, can: ['investable'], prt: null, exp: null, nonce: 'mkt-1' });

const { zoeService: zoe } = makeZoeKitForTest();
const ist = makeIssuerKit('IST');
const istAmt = (v) => AmountMath.make(ist.brand, v);
const namesByAddress = Far('namesByAddress', { lookup: async () => ist.issuer.makeEmptyPurse().getDepositFacet() });
const bundle = await bundleSource(require.resolve('./income-share.js'));
const installation = await E(zoe).install(bundle);

async function market(creatorPub, cap) {
  const { instance } = await E(zoe).startInstance(installation, harden({ Capital: ist.issuer }),
    harden({ p0: 1_000_000n, k: 100_000n, reserveBp: 7000n, lineage: [], creatorAddress: 'agoric1creator', creatorPub, investableCap: cap }),
    harden({ namesByAddress }));
  const pf = await E(zoe).getPublicFacet(instance);
  const sharesBrand = (await E(zoe).getTerms(instance)).brands.Shares;
  const invest = async (q) => {
    const cost = await E(pf).quote(BigInt(q));
    const seat = await E(zoe).offer(await E(pf).makeInvestInvitation(),
      harden({ give: { Capital: istAmt(cost) }, want: { Shares: AmountMath.make(sharesBrand, BigInt(q)) } }),
      harden({ Capital: ist.mint.mintPayment(istAmt(cost)) }));
    return { result: await E(seat).getOfferResult(), sharesPayment: await E(seat).getPayout('Shares') };
  };
  const redeem = async (sharesPayment) => {
    const amt = await E((await E(zoe).getTerms(instance)).issuers.Shares).getAmountOf(sharesPayment);
    const seat = await E(zoe).offer(await E(pf).makeRedeemInvitation(),
      harden({ give: { Shares: amt }, want: { Proceeds: AmountMath.makeEmpty(ist.brand) } }), harden({ Shares: sharesPayment }));
    return { result: await E(seat).getOfferResult(), proceeds: (await E(ist.issuer).getAmountOf(await E(seat).getPayout('Proceeds'))).value };
  };
  return { pf, invest, redeem };
}

log('— investable-cap seam (real Zoe, ADR 0032 §8) —\n');
const creator = await genKey();
const cap = await investableCap(creator);

log('(1) honest cap — the market opens:');
const m = await market(creator.pub, cap);
ok(await E(m.pf).isOpen(), 'isOpen() true with the creator-signed cap');
const bob = await m.invest(5);
ok(bob.result.ok === true, `invest succeeds (${bob.result.ok ? `${bob.result.shares} shares minted` : bob.result.reason})`);

log('\n(2) a non-creator cannot open the market (valid sig, but not rooted in the creator):');
const attacker = await genKey();
const forged = await signCap(attacker.kp, { iss: attacker.pub, aud: attacker.pub, sub: `market:${creator.pub}`, can: ['investable'], prt: null, exp: null, nonce: 'mkt-1' });
const mF = await market(creator.pub, forged);
ok(!(await E(mF.pf).isOpen()), 'isOpen() false — the attacker-issued cap is refused');
const fb = await mF.invest(5);
ok(fb.result.ok === false && /not rooted/.test(fb.result.reason), `invest refused: ${fb.result.reason}`);

log('\n(3) a tampered honest cap (field changed after signing) — bad signature:');
const tampered = { ...cap, claims: { ...cap.claims, sub: `market:${creator.pub}EVIL` } };
const mT = await market(creator.pub, tampered);
const tb = await mT.invest(5);
ok(tb.result.ok === false && /bad signature/.test(tb.result.reason), `invest refused: ${tb.result.reason}`);

log('\n(4) the creator revokes — the market closes, but holders can still redeem (perpetual NAV floor):');
const sig = await signRevoke(creator.kp, cap.id);
const rv = await E(m.pf).revokeMarket({ sig });
ok(rv.ok === true, 'revokeMarket accepted the creator signature');
ok(!(await E(m.pf).isOpen()), 'isOpen() false after revoke');
const after = await m.invest(5);
ok(after.result.ok === false && /revoked/.test(after.result.reason), `new invest refused: ${after.result.reason}`);
const out = await m.redeem(bob.sharesPayment);
ok(out.result.ok === true && out.proceeds > 0n, `an existing holder STILL redeems after revoke (got ${out.proceeds} uist) — the floor is perpetual`);

log('\n(5) a forged revoke signature is rejected:');
let badRevoke = false;
try { await E(mF.pf).revokeMarket({ sig: await signRevoke(attacker.kp, forged.id) }); } catch { badRevoke = true; }
ok(badRevoke, 'revokeMarket with a non-creator signature throws');

log('\n' + (fail === 0
  ? `✓✓✓ investable-cap seam PROVEN (${pass} checks): the Zoe contract is the membrane — the market opens only on\n      the creator's verified investable cap, a forged or tampered cap is refused in-vat, and a creator-signed\n      revoke closes new investment while redeem stays open. Caps all the way, gated at the contract seam.`
  : `✗ ${fail} of ${pass + fail} checks failed`));
process.exit(fail === 0 ? 0 : 1);
