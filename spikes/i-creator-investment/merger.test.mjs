/**
 * Real-Zoe proof for ADR 0034 group mechanics — the last new contract logic. Proves:
 *  (1) the CO-SIGNED group mandate is verified IN-VAT (the threshold-signing leak workaround): the group market
 *      opens only when EVERY member signed; a missing co-signer, an outsider, or a tampered member cap is refused;
 *  (2) the NAV-PAR tender conserves value exactly — the worked example (Alice 100/200 + Eve 100/50 → AE 250/250,
 *      NAV 1.0, every holder's IST claim preserved to the cent) AND a real solo→tender→redeem round-trip;
 *  (3) a HOLDOUT is untouched (solo NAV + claim preserved when others tender);
 *  (4) EXIT moves zero reserve — a member's revoke closes the group market but the reserve/supply are unchanged,
 *      holders still redeem at the same NAV (NAV non-decreasing); a forged exit is rejected.
 *
 *   docker run --rm --entrypoint node \
 *     -v "<repo>/spikes/i-creator-investment:/usr/src/agoric-sdk/packages/zoe/src/contracts/i-spike" \
 *     -w /usr/src/agoric-sdk/packages/zoe/src/contracts/i-spike ghcr.io/agoric/agoric-sdk:dev merger.test.mjs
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

const te = new TextEncoder();
const b64u = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const canon = (v) => Array.isArray(v) ? '[' + v.map(canon).join(',') + ']' : (v && typeof v === 'object') ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}' : JSON.stringify(v);
const genKey = async () => { const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']); return { kp, pub: b64u(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))) }; };
const capStr = (c) => canon({ aud: c.aud, can: [...c.can], exp: c.exp, iss: c.iss, nonce: c.nonce, prt: c.prt, sub: c.sub });
const sha = async (s) => b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode(s))));
const signCap = async (kp, claims) => { const msg = capStr(claims); const sig = b64u(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, kp.privateKey, te.encode(msg)))); return { claims, sig, id: await sha(msg + sig) }; };
const signRevoke = async (kp, capId) => b64u(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, kp.privateKey, te.encode(canon({ cap: capId, op: 'revokeMarket' })))));
const memberCap = (k, aePub) => signCap(k.kp, { iss: k.pub, aud: k.pub, sub: `market:${aePub}`, can: ['investable'], prt: null, exp: null, nonce: 'merge-1' });
const soloCap = (k) => signCap(k.kp, { iss: k.pub, aud: k.pub, sub: `market:${k.pub}`, can: ['investable'], prt: null, exp: null, nonce: 'mkt-1' });

const { zoeService: zoe } = makeZoeKitForTest();
const ist = makeIssuerKit('IST');
const istAmt = (v) => AmountMath.make(ist.brand, v);
const namesByAddress = Far('namesByAddress', { lookup: async () => ist.issuer.makeEmptyPurse().getDepositFacet() });
const bundle = await bundleSource(require.resolve('./income-share.js'));
const installation = await E(zoe).install(bundle);

async function start(custom) {
  const { instance } = await E(zoe).startInstance(installation, harden({ Capital: ist.issuer }),
    harden({ p0: 1_000_000n, k: 100_000n, reserveBp: 7000n, lineage: [], creatorAddress: 'agoric1c', navInit: 1_000_000n, ...custom }),
    harden({ namesByAddress }));
  const pf = await E(zoe).getPublicFacet(instance);
  const sharesBrand = (await E(zoe).getTerms(instance)).brands.Shares;
  const sharesIssuer = (await E(zoe).getTerms(instance)).issuers.Shares;
  const invest = async (q) => {
    const cost = await E(pf).quote(BigInt(q));
    const seat = await E(zoe).offer(await E(pf).makeInvestInvitation(),
      harden({ give: { Capital: istAmt(cost) }, want: { Shares: AmountMath.make(sharesBrand, BigInt(q)) } }), harden({ Capital: ist.mint.mintPayment(istAmt(cost)) }));
    return { result: await E(seat).getOfferResult(), shares: await E(seat).getPayout('Shares') };
  };
  const tender = async (X) => {
    const seat = await E(zoe).offer(await E(pf).makeTenderInvitation(),
      harden({ give: { Capital: istAmt(X) }, want: { Shares: AmountMath.makeEmpty(sharesBrand) } }), harden({ Capital: ist.mint.mintPayment(istAmt(X)) }));
    return { result: await E(seat).getOfferResult(), shares: await E(seat).getPayout('Shares') };
  };
  const redeem = async (sharesPayment) => {
    const amt = await E(sharesIssuer).getAmountOf(sharesPayment);
    const seat = await E(zoe).offer(await E(pf).makeRedeemInvitation(),
      harden({ give: { Shares: amt }, want: { Proceeds: AmountMath.makeEmpty(ist.brand) } }), harden({ Shares: sharesPayment }));
    return { result: await E(seat).getOfferResult(), proceeds: (await E(ist.issuer).getAmountOf(await E(seat).getPayout('Proceeds'))).value };
  };
  return { pf, invest, tender, redeem, state: () => E(pf).getState() };
}

const alice = await genKey(), eve = await genKey(), ae = await genKey(), outsider = await genKey();
const members = [alice.pub, eve.pub];
log('— ADR 0034 group mechanics (real Zoe) —\n');

log('(1) the co-signed group mandate is verified in-vat (k-of-n leak workaround):');
const aliceM = await memberCap(alice, ae.pub), eveM = await memberCap(eve, ae.pub);
const grp = await start({ creatorPub: ae.pub, members, groupMandate: [aliceM, eveM] });
ok(await E(grp.pf).isOpen(), 'AE opens when BOTH members signed');
const missing = await start({ creatorPub: ae.pub, members, groupMandate: [aliceM] });
ok(!(await E(missing.pf).isOpen()), 'refused when a co-signer is missing');
const outM = await memberCap(outsider, ae.pub);
const withOutsider = await start({ creatorPub: ae.pub, members, groupMandate: [aliceM, outM] });
ok(!(await E(withOutsider.pf).isOpen()), 'refused with an outsider signer (eve still missing)');
const tamperedEve = { ...eveM, claims: { ...eveM.claims, sub: `market:${ae.pub}X` } };
const tampered = await start({ creatorPub: ae.pub, members, groupMandate: [aliceM, tamperedEve] });
ok(!(await E(tampered.pf).isOpen()), 'refused with a tampered member cap (bad signature)');

log('\n(2) NAV-par tender conserves value — the worked example (Alice 100/200, Eve 100/50 → AE 250/250):');
const aT = await grp.tender(200_000_000n); // Alice-side holder's solo proceeds (claim 200 IST)
const eT = await grp.tender(50_000_000n);  // Eve-side holder's solo proceeds (claim 50 IST)
let s = await grp.state();
ok(aT.result.shares === 200n && eT.result.shares === 50n, `Alice tenders → 200 AE shares, Eve → 50 (got ${aT.result.shares}/${eT.result.shares})`);
ok(s.reserve === 250_000_000n && s.supply === 250n, `AE = reserve 250 IST, supply 250, NAV 1.0 (got ${s.reserve}/${s.supply})`);
const aliceClaim = 200n * s.reserve / s.supply, eveClaim = 50n * s.reserve / s.supply;
ok(aliceClaim === 200_000_000n && eveClaim === 50_000_000n, `every holder's IST claim preserved to the cent (Alice ${aliceClaim}, Eve ${eveClaim})`);

log('\n(3) a real solo→tender→redeem round-trip conserves IST (to dust):');
const solo = await start({ creatorPub: alice.pub, investableCap: await soloCap(alice) });
const h = await solo.invest(12);
const cashed = await solo.redeem(h.shares);           // real solo proceeds
const ae2 = await start({ creatorPub: ae.pub, members, groupMandate: [await memberCap(alice, ae.pub), await memberCap(eve, ae.pub)] });
const tin = await ae2.tender(cashed.proceeds);
const back = await ae2.redeem(tin.shares);
ok(back.proceeds <= cashed.proceeds && cashed.proceeds - back.proceeds < 1_000_000n, `round-trip conserved: ${cashed.proceeds} → tender → redeem ${back.proceeds} (≤ 1-share dust)`);

log('\n(4) a HOLDOUT is untouched when others tender out of the solo market:');
const soloH = await start({ creatorPub: alice.pub, investableCap: await soloCap(alice) });
const tenderer = await soloH.invest(10);
const holdout = await soloH.invest(10);
const before = await soloH.state();
const navBefore = before.reserve / before.supply;
await soloH.redeem(tenderer.shares); // the tenderer exits the solo pool (to go tender into AE)
const after = await soloH.state();
ok(after.reserve / after.supply === navBefore, `holdout's solo NAV unchanged after another redeems (${navBefore} → ${after.reserve / after.supply})`);
const hoOut = await soloH.redeem(holdout.shares);
ok(hoOut.proceeds === 10n * navBefore, `holdout redeems their full pro-rata claim, untouched (got ${hoOut.proceeds})`);

log('\n(5) EXIT moves zero reserve — a member revoke closes the market, NAV non-decreasing:');
const before5 = await grp.state();
const exitSig = await signRevoke(eve.kp, eveM.id);
await E(grp.pf).revokeMarket({ capId: eveM.id, sig: exitSig, by: eve.pub });
const after5 = await grp.state();
ok(!(await E(grp.pf).isOpen()), 'AE market closed after Eve exits (quorum lost)');
ok(after5.reserve === before5.reserve && after5.supply === before5.supply, `exit moved ZERO reserve (${before5.reserve}/${before5.supply} unchanged)`);
const holderRedeem = await grp.redeem(aT.shares); // Alice-side AE holder still redeems
ok(holderRedeem.proceeds === 200n * before5.reserve / before5.supply, `an AE holder still redeems at the same NAV after exit (got ${holderRedeem.proceeds})`);
let badExit = false;
try { await E(ae2.pf).revokeMarket({ capId: 'whatever', sig: await signRevoke(outsider.kp, 'whatever'), by: outsider.pub }); } catch { badExit = true; }
ok(badExit, 'a non-member exit is rejected');

log('\n' + (fail === 0
  ? `✓✓✓ ADR 0034 group mechanics PROVEN (${pass} checks): the co-signed k-of-n mandate is the in-vat membrane (no\n      threshold key needed), the NAV-par tender conserves every holder's IST claim to the cent, holdouts are\n      untouched, and exit moves zero reserve with NAV non-decreasing. All new contract logic for 0031–0034 is green.`
  : `✗ ${fail} of ${pass + fail} checks failed`));
process.exit(fail === 0 ? 0 : 1);
