/**
 * ADR 0032 §F (targeted private matching) — proves the seal/open round-trip used by sealed listings, against the
 * REAL vendored tweetnacl (the same primitive loan-crypto.ts wraps). A seller seals a listing TO a buyer's enc
 * pubkey; only the buyer's seed re-derives the key that opens it; a wrong seed gets null (trial-decrypt rejects).
 *   Run: node spikes/i-creator-investment/seal-roundtrip.test.mjs   (from the repo root)
 */
import nacl from '../../prototype/src/tweetnacl.js';
import { webcrypto } from 'node:crypto';
const crypto = webcrypto;
nacl.setPRNG((x, n) => { x.set(crypto.getRandomValues(new Uint8Array(n))); });

let pass = 0, fail = 0;
const ok = (c, label) => { if (c) { pass++; console.log('  ✓', label); } else { fail++; console.log('  ✗', label); } };
const te = new TextEncoder(), td = new TextDecoder();
const b64u = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = (s) => new Uint8Array(Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
const cat = (a, b) => { const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; };
const sha256 = async (b) => new Uint8Array(await crypto.subtle.digest('SHA-256', b));

// mirror loan-crypto.ts exactly
const encKey = async (seed) => nacl.box.keyPair.fromSecretKey(await sha256(cat(seed, te.encode('moimoi/enc-key/v1'))));
const encPublicKey = async (seed) => b64u((await encKey(seed)).publicKey);
async function sealTo(recipientEncPub, data) {
  const eph = nacl.box.keyPair();
  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  const ct = nacl.box(te.encode(JSON.stringify(data)), nonce, fromB64u(recipientEncPub), eph.secretKey);
  return { eph: b64u(eph.publicKey), nonce: b64u(nonce), ct: b64u(ct) };
}
async function openSealedToMe(seed, blob) {
  const k = await encKey(seed);
  const pt = nacl.box.open(fromB64u(blob.ct), fromB64u(blob.nonce), fromB64u(blob.eph), k.secretKey);
  return pt ? JSON.parse(td.decode(pt)) : null;
}

console.log('— ADR 0032 §F seal/open round-trip (real tweetnacl) —\n');
const sellerSeed = crypto.getRandomValues(new Uint8Array(32));
const buyerSeed = crypto.getRandomValues(new Uint8Array(32));
const eveSeed = crypto.getRandomValues(new Uint8Array(32));

const listing = { seller: 'POSpub', market: 'mkt1', nonce: 'n-abc', op: 'sell', q: 4, minPrice: '6000000', payoutAddress: 'agoric1pay', sig: 'SELLSIG' };

const buyerEncPub = await encPublicKey(buyerSeed); // the seller fetches this by @handle (published, ADR 0032 §F C1)
ok(typeof buyerEncPub === 'string' && buyerEncPub.length >= 42, 'buyer publishes a 32-byte X25519 enc pubkey (b64url)');

const blob = await sealTo(buyerEncPub, listing); // the seller seals the signed listing to the buyer
ok(blob.eph && blob.nonce && blob.ct && !JSON.stringify(blob).includes('SELLSIG'), 'sealed blob is opaque — the plaintext (q/minPrice/sig) is NOT visible in it');

const openedByBuyer = await openSealedToMe(buyerSeed, blob);
ok(openedByBuyer && openedByBuyer.q === 4 && openedByBuyer.minPrice === '6000000' && openedByBuyer.sig === 'SELLSIG', 'the targeted buyer opens it → recovers the exact signed listing (q/minPrice/sig intact)');

const openedByEve = await openSealedToMe(eveSeed, blob);
ok(openedByEve === null, 'a non-recipient (trial-decrypting the board) gets null — cannot read a private offer that is not theirs');

const openedBySeller = await openSealedToMe(sellerSeed, blob);
ok(openedBySeller === null, "even the seller can't reopen it (sealed to the buyer's key) — which is why their own sealed listing shows opaque-but-cancellable in the UI");

console.log('\n' + (fail === 0
  ? `✓✓✓ seal/open PROVEN (${pass} checks): targeted listings are readable only by the chosen buyer; everyone else (incl. the seller) trial-decrypts to null.`
  : `✗ ${fail} of ${pass + fail} checks failed`));
process.exit(fail === 0 ? 0 : 1);
