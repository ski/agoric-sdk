// @ts-check
/**
 * The loan/lien registry as an Agoric contract (ADR 0011) — lending against capabilities, on consensus.
 *
 * Wraps the proven `makeLoanRegistry` logic, sourcing its capabilities from the chain (mirrors
 * ownership-registry-contract):
 *   - now      ← the chain timer (`timerService`), resolved per time-dependent call (dueAt / default);
 *   - publish  ← `chainStorage` (one child node per loan → the public, tamper-evident projection);
 *   - verify   ← Ed25519. Default: BUNDLED pure-JS tweetnacl (runs under XS/SES, no WebCrypto). A `verifier`
 *                may be injected to override (the Node proof). Passkey signs (WebCrypto); contract verifies
 *                (tweetnacl) — the cross-impl of production.
 *   - eligible ← the collateral gate: each pledged post must EXIST and be OWNED by the borrower. Sourced
 *                from an injected `eligibility` facet (on-chain: the posts/ownership registry). DEFAULT-DENY
 *                if absent — you cannot pledge what the contract can't confirm you own (and never a
 *                not-yet-authored post: the governing principle, ADR 0011).
 *
 * No Zoe issuers/assets here — authority is signatures (dual consent at origination, the borrower at
 * redemption). The principal + the income redirect live in the SEPARATE Zoe loan contract (the payment
 * layer), which calls `creditIncome` as real income flows. This registry is the lien + lifecycle of record.
 *
 * privateArgs: { timerService, storageNode, eligibility: { eligible(borrowerPub, collateral[]) }, verifier? }
 */
import { Far, E } from '@endo/far';
import nacl from './tweetnacl.js';
import { makeLoanRegistry } from './loan-registry.js';

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64LUT = (() => { const m = {}; for (let i = 0; i < B64.length; i++) m[B64[i]] = i; return m; })();
const b64uToBytes = (s) => {
  let bits = 0, val = 0;
  const out = [];
  for (const ch of String(s)) {
    const d = B64LUT[ch];
    if (d === undefined) continue;
    val = (val << 6) | d; bits += 6;
    if (bits >= 8) { bits -= 8; out.push((val >> bits) & 0xff); }
  }
  return new Uint8Array(out);
};

export const start = async (zcf, privateArgs) => {
  const { verifier, eligibility, ownership, timerService, storageNode } = privateArgs;
  const verify = verifier
    ? (pub, msg, sig) => E(verifier).verify(pub, msg, sig)
    : (pub, msg, sig) => { try { return nacl.sign.detached.verify(msg, b64uToBytes(sig), b64uToBytes(pub)); } catch { return false; } };
  // DEFAULT-DENY: with no eligibility oracle wired, nothing can be pledged (the principle's safe default).
  const eligible = eligibility ? (b, c) => E(eligibility).eligible(b, c) : () => false;
  // resolve a party's CURRENT owner key via the ownership registry, so a lien binds the account (and survives
  // key recovery) — identity if no ownership registry is wired (the standalone contract test).
  const ownerKeyOf = ownership
    ? async (id) => { const s = await E(ownership).getState({ accountId: id }); return s ? s.owner : null; }
    : (id) => id;

  const publish = async (loanId, view) => {
    const child = await E(storageNode).makeChildNode(String(loanId).replace(/[^a-zA-Z0-9_-]/g, '_'));
    await E(child).setValue(JSON.stringify(view));
  };
  const nowMs = async () => {
    const t = await E(timerService).getCurrentTimestamp();
    return Number(t && typeof t === 'object' ? t.absValue : t);
  };

  const reg = makeLoanRegistry({ verify, eligible, publish, ownerKeyOf });

  const handleOp = async (op, a) => {
    switch (op) {
      case 'originate': return reg.originate({ ...a, now: await nowMs() });
      case 'redeem': return reg.redeem({ ...a, now: await nowMs() });
      case 'markDefault': return reg.markDefault({ ...a, now: await nowMs() });
      case 'creditIncome': return reg.creditIncome(a);
      default: return { ok: false, reason: `unknown op ${op}` };
    }
  };

  const publicFacet = Far('LoanRegistry', {
    // direct methods — for in-vat callers (and the Zoe proof). Off-chain callers use the invitation below.
    originate: async (a) => reg.originate({ ...a, now: await nowMs() }),
    redeem: async (a) => reg.redeem({ ...a, now: await nowMs() }),
    markDefault: async (a) => reg.markDefault({ ...a, now: await nowMs() }),
    creditIncome: (a) => reg.creditIncome(a),
    getLoan: (a) => reg.getLoan(a),
    getLien: (a) => reg.getLien(a),
    // OFF-CHAIN WRITE PATH: a smart wallet executes this no-payment invitation. Authority is the signature(s)
    // inside the op, so the platform wallet can sponsor-submit. The op is a single JSON-string `payload`
    // (avoids per-field smallcaps escaping of b64url sigs/pubs); a direct `{ op, ...args }` is also accepted.
    makeLoanInvitation: () =>
      zcf.makeInvitation(
        async (seat, offerArgs) => {
          seat.exit();
          const a = offerArgs?.payload ? JSON.parse(offerArgs.payload) : (offerArgs ?? {});
          return harden(await handleOp(a.op, a));
        },
        'moimoi-loan',
      ),
  });

  return harden({ publicFacet });
};
harden(start);
