// @ts-check
/**
 * cap-verify — in-vat verification of a signed capability (ADR 0006), for ADR 0032's "investable" cap. This is
 * the same seam loan-registry.js runs for borrow/trade mandates: the Zoe contract is the membrane — it re-checks
 * the creator's signature over the SAME canonical bytes src/signed-cap.ts signs (`canon` here == its `stable`),
 * using bundled tweetnacl (crypto.subtle isn't available in the contract vat). The operator holds no key and
 * cannot forge; a tampered cap breaks the signature; a revoked cap id is refused.
 */
import nacl from './tweetnacl.js';

const te = new TextEncoder();

// recursive sorted-key serialization — byte-identical to signed-cap.ts `stable`/`canonical`.
export const canon = (v) => {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
};

// the exact field set + order signed-cap.ts hashes: { aud, can, exp, iss, nonce, prt, sub, cav? }.
export const capMsg = (c) => {
  const o = { aud: c.aud, can: [...c.can], exp: c.exp, iss: c.iss, nonce: c.nonce, prt: c.prt, sub: c.sub };
  if (c.cav != null) o.cav = c.cav;
  return te.encode(canon(o));
};

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64LUT = (() => { const m = {}; for (let i = 0; i < B64.length; i++) m[B64[i]] = i; return m; })();
const b64uToBytes = (s) => {
  let bits = 0, val = 0; const out = [];
  for (const ch of String(s)) { const d = B64LUT[ch]; if (d === undefined) continue; val = (val << 6) | d; bits += 6; if (bits >= 8) { bits -= 8; out.push((val >> bits) & 0xff); } }
  return new Uint8Array(out);
};

/** Ed25519 verify (b64url pub + sig), bundled — the same primitive lending-contract.js uses in-vat. */
export const verifySig = (pub, msgBytes, sig) => { try { return nacl.sign.detached.verify(msgBytes, b64uToBytes(sig), b64uToBytes(pub)); } catch { return false; } };

/** message a creator signs to revoke (close) her market — { op:'revokeMarket', cap:<capId> }. */
export const revokeMsg = (capId) => te.encode(canon({ cap: capId, op: 'revokeMarket' }));


/**
 * ADR 0076 (#155) — VERIFY A DEVICE-AUTH CHAIN, in-vat and synchronously.
 *
 * The problem this exists for: `iss !== creatorPub` refused every edition a DESKTOP opened, because the desktop
 * signs with its own device key while the worker fills `creatorPub` from the account row. That is the ACL shape the
 * whole system exists to avoid — matching one key against a stored identity instead of verifying a presented chain.
 * A device is not "an identity the venue recognises"; it is a key the account DELEGATED to, and the delegation is a
 * cap the caller can present.
 *
 * Rules mirror `signed-cap.ts verifyChain`, minus one: the content-id (`sha256(msg + sig) === link.id`) is NOT
 * checked, because this vat has tweetnacl (sha512) and no sha256. That check is tamper-detection on top of the
 * signature, and every field it protects is already inside the signed message — a tampered claim breaks the
 * signature first. What it would ALSO pin is `prt` referencing one specific parent instance; with self-reported
 * ids, an attacker could only ever swap in another cap the SAME issuer signed, so authority still traces to
 * `creatorPub` either way. Documented rather than silently dropped.
 */
export const verifyDeviceAuthChain = (chain, { accountPub, devicePub, now = 0 }) => {
  if (!Array.isArray(chain) || chain.length === 0) return { ok: false, reason: 'no device-auth' };
  for (let i = 0; i < chain.length; i++) {
    const link = chain[i];
    if (!link || !link.claims || !link.sig) return { ok: false, reason: `device-auth ${i}: malformed` };
    const c = link.claims;
    if (!verifySig(c.iss, capMsg(c), link.sig)) return { ok: false, reason: `device-auth ${i}: bad signature` };
    if (c.exp != null && c.exp < now) return { ok: false, reason: `device-auth ${i}: expired` };
    if (i === 0) {
      if (c.prt !== null) return { ok: false, reason: 'device-auth root must have no parent' };
      if (c.iss !== accountPub) return { ok: false, reason: 'device-auth not rooted in the account key' };
      if (c.sub !== `account:${accountPub}`) return { ok: false, reason: 'device-auth root has the wrong subject' };
    } else {
      const parent = chain[i - 1];
      if (c.prt !== parent.id) return { ok: false, reason: `device-auth ${i}: parent mismatch` };
      if (c.iss !== parent.claims.aud) return { ok: false, reason: `device-auth ${i}: issuer does not hold parent` };
      if (c.sub !== parent.claims.sub) return { ok: false, reason: `device-auth ${i}: subject changed` };
      // attenuation: a device may never be handed rights its granter did not hold
      const pc = parent.claims.can || [];
      if (!Array.isArray(c.can) || !c.can.every((r) => pc.includes(r))) return { ok: false, reason: `device-auth ${i}: rights escalation` };
      if (parent.claims.exp != null && (c.exp == null || c.exp > parent.claims.exp)) {
        return { ok: false, reason: `device-auth ${i}: expiry escalation` };
      }
    }
  }
  const leaf = chain[chain.length - 1];
  if (leaf.claims.aud !== devicePub) return { ok: false, reason: 'device-auth does not name this device' };
  return { ok: true };
};

/** Does `signerPub` speak for `creatorPub`? Either it IS the account key, or it holds a device-auth chain from it.
 *  One helper, so the market cap and the edition cap cannot drift apart on who counts as the creator. */
// Exported (#73/13,14,18): the creator-market's declare-stake / close / group-exit ops used to check the account key
// signature DIRECTLY, with no delegation path — so a linked DESKTOP device (which signs with its own key, ADR 0076)
// could never perform them, while market-OPEN already accepted the same device via verifyInvestableCap. This is the
// shared gate that lets those ops honour a presented device-auth chain too.
export const speaksForCreator = (signerPub, { creatorPub, deviceAuth, now }) => {
  if (signerPub === creatorPub) return { ok: true };
  if (!deviceAuth) return { ok: false, reason: 'not rooted in the creator' };
  const v = verifyDeviceAuthChain(deviceAuth, { accountPub: creatorPub, devicePub: signerPub, now });
  return v.ok ? { ok: true } : { ok: false, reason: `not rooted in the creator: ${v.reason}` };
};

/**
 * Verify the creator's INVESTABLE cap: a self-issued root (iss === aud === creatorPub, prt === null) over
 * `market:<creatorPub>` carrying the `investable` right, signature valid, not expired, not revoked. Returns
 * { ok } | { ok:false, reason }. The market opens iff this passes — closing it = revoking the cap.
 */
export const verifyInvestableCap = (cap, { creatorPub, now = 0, revoked, deviceAuth }) => {
  if (!cap || !cap.claims || !cap.sig) return { ok: false, reason: 'no cap' };
  const c = cap.claims;
  if (!verifySig(c.iss, capMsg(c), cap.sig)) return { ok: false, reason: 'bad signature' };
  const who = speaksForCreator(c.iss, { creatorPub, deviceAuth, now });
  if (!who.ok) return { ok: false, reason: who.reason };
  if (c.iss !== c.aud || c.prt !== null) return { ok: false, reason: 'not a self-issued root' }; // self-issued BY THE SIGNER — which may be a device speaking for the creator (checked above)
  if (c.sub !== `market:${creatorPub}`) return { ok: false, reason: 'wrong subject' };
  if (!Array.isArray(c.can) || !c.can.includes('investable')) return { ok: false, reason: 'missing investable right' };
  if (c.exp != null && c.exp < now) return { ok: false, reason: 'expired' };
  if (revoked && cap.id != null && revoked.has(cap.id)) return { ok: false, reason: 'revoked' };
  return { ok: true };
};

/**
 * Verify the creator's MINTABLE cap (ADR 0031): a self-issued root (iss === aud === creatorPub, prt === null)
 * over `edition:<postId>` carrying the `mintable` right, signature valid, not expired, not revoked. The post's
 * edition market opens iff this passes — closing it = revoking the cap. Mirrors verifyInvestableCap (the
 * "mintable" cap is to a post what "investable" is to a creator), so the membrane is identical.
 */
export const verifyMintableCap = (cap, { creatorPub, postId, now = 0, revoked, deviceAuth }) => {
  if (!cap || !cap.claims || !cap.sig) return { ok: false, reason: 'no cap' };
  const c = cap.claims;
  if (!verifySig(c.iss, capMsg(c), cap.sig)) return { ok: false, reason: 'bad signature' };
  const who = speaksForCreator(c.iss, { creatorPub, deviceAuth, now });
  if (!who.ok) return { ok: false, reason: who.reason };
  if (c.iss !== c.aud || c.prt !== null) return { ok: false, reason: 'not a self-issued root' }; // self-issued BY THE SIGNER — which may be a device speaking for the creator (checked above)
  if (c.sub !== `edition:${postId}`) return { ok: false, reason: 'wrong subject' };
  if (!Array.isArray(c.can) || !c.can.includes('mintable')) return { ok: false, reason: 'missing mintable right' };
  if (c.caveats?.noEdition === true) return { ok: false, reason: 'noEdition caveat' };
  if (c.exp != null && c.exp < now) return { ok: false, reason: 'expired' };
  if (revoked && cap.id != null && revoked.has(cap.id)) return { ok: false, reason: 'revoked' };
  return { ok: true };
};

/**
 * Verify a CO-SIGNED GROUP MANDATE (ADR 0034) — the threshold-signing leak workaround. S4 is key RECOVERY, not
 * multi-party signing, so a group's k-of-n control can't be a threshold key; instead the contract requires k
 * INDEPENDENT member signatures, each a self-issued root authorizing the group market (sub `market:<aePub>`,
 * right `investable`), and verifies them in-vat — exactly the membrane verifyInvestableCap runs, multiplied. The
 * group account is an ordinary single-key account; k-of-n lives HERE, in the contract's signature check.
 * Requires EVERY member in `members` to have signed (full quorum for the spike; a k-of-n threshold is a count
 * check away). No outsider may sign. Returns { ok, signers } | { ok:false, reason }.
 */
export const verifyGroupMandate = (mandate, { members, aePub, now = 0, revoked }) => {
  if (!Array.isArray(mandate) || mandate.length === 0) return { ok: false, reason: 'no mandate' };
  if (!Array.isArray(members) || members.length === 0) return { ok: false, reason: 'no members' };
  const signers = new Set();
  for (const cap of mandate) {
    if (!cap || !cap.claims || !cap.sig) return { ok: false, reason: 'malformed member cap' };
    const c = cap.claims;
    if (!verifySig(c.iss, capMsg(c), cap.sig)) return { ok: false, reason: 'bad member signature' };
    if (c.iss !== c.aud || c.prt !== null) return { ok: false, reason: 'member cap not a self-issued root' };
    if (c.sub !== `market:${aePub}`) return { ok: false, reason: 'member cap wrong subject' };
    if (!Array.isArray(c.can) || !c.can.includes('investable')) return { ok: false, reason: 'member cap missing investable right' };
    if (c.exp != null && c.exp < now) return { ok: false, reason: 'member cap expired' };
    if (revoked && cap.id != null && revoked.has(cap.id)) return { ok: false, reason: 'member cap revoked' };
    // #73/16 — THE MEMBER IS AN ACCOUNT, and on desktop the co-sign was signed by that account's DEVICE key (ADR 0076),
    // not the account key. `c.iss` is therefore the DEVICE; the member is `cap.memberAccount`, and the presented
    // `cap.deviceAuth` must prove the device speaks for it — the same delegation market-open uses. On web the co-sign IS
    // account-signed, so `memberAccount` is absent (falls back to `c.iss`) and speaksForCreator short-circuits on iss===member.
    const member = cap.memberAccount || c.iss;
    if (!speaksForCreator(c.iss, { creatorPub: member, deviceAuth: cap.deviceAuth, now }).ok) return { ok: false, reason: 'co-sign does not speak for its member' };
    if (!members.includes(member)) return { ok: false, reason: 'outsider signer' };
    signers.add(member);
  }
  for (const m of members) if (!signers.has(m)) return { ok: false, reason: `missing co-signer ${String(m).slice(0, 8)}…` };
  return { ok: true, signers: [...signers] };
};

/**
 * ADR 0155 — verify a Protocol DAO MonetaryMandateCap in-vat.
 * Requires an explicit consensus timestamp `now` (never defaults to 0), monotonic `epochSeq`,
 * bounded `hardEpochMintCap`, valid `burnBp` range, and non-empty `approvedSinks`.
 */
export const verifyMonetaryMandateCap = (
  cap,
  { charterPub, stewardPub, chainId, minEpochSeq = 0, now, revoked, deviceAuth } = {},
) => {
  if (typeof now !== 'number' || !Number.isFinite(now) || now <= 0) {
    return { ok: false, reason: 'explicit consensus time required' };
  }
  if (!cap || !cap.claims || !cap.sig) return { ok: false, reason: 'no mandate cap' };
  const c = cap.claims;
  if (!verifySig(c.iss, capMsg(c), cap.sig)) return { ok: false, reason: 'bad signature' };
  if (charterPub && !speaksForCreator(c.iss, { creatorPub: charterPub, deviceAuth, now }).ok) {
    return { ok: false, reason: 'not rooted in protocol charter' };
  }
  if (stewardPub && c.aud !== stewardPub) return { ok: false, reason: 'steward mismatch' };
  if (c.sub !== `monetary-policy:${chainId}`) return { ok: false, reason: 'wrong monetary-policy subject' };
  if (!Array.isArray(c.can) || (!c.can.includes('mint-epoch') && !c.can.includes('set-burn-bp'))) {
    return { ok: false, reason: 'missing monetary policy right' };
  }
  if (c.exp == null || c.exp < now) return { ok: false, reason: 'mandate expired or unbounded' };
  if (revoked && cap.id != null && revoked.has(cap.id)) return { ok: false, reason: 'mandate revoked' };
  const cav = c.cav || {};
  if (typeof cav.epochSeq !== 'number' || cav.epochSeq < minEpochSeq) {
    return { ok: false, reason: 'stale or missing epochSeq' };
  }
  let hardCap = 0n;
  try { hardCap = BigInt(cav.hardEpochMintCap || '0'); } catch { hardCap = 0n; }
  if (hardCap <= 0n) return { ok: false, reason: 'hardEpochMintCap must be positive' };
  if (
    typeof cav.minBurnBp !== 'number' || typeof cav.maxBurnBp !== 'number' ||
    cav.minBurnBp < 0 || cav.maxBurnBp > 10000 || cav.minBurnBp > cav.maxBurnBp
  ) {
    return { ok: false, reason: 'invalid burnBp range' };
  }
  if (!Array.isArray(cav.approvedSinks) || cav.approvedSinks.length === 0) {
    return { ok: false, reason: 'approvedSinks required' };
  }
  return { ok: true, cav };
};

harden(canon); harden(capMsg); harden(verifySig); harden(revokeMsg); harden(verifyInvestableCap); harden(verifyDeviceAuthChain); harden(verifyMintableCap); harden(verifyGroupMandate); harden(verifyMonetaryMandateCap);
