// @ts-check
/**
 * The post-ownership registry as an Agoric contract (ADR 0011) — per-post ownership on consensus.
 *
 * Wraps the proven `makePostRegistry` logic, sourcing its capabilities from the chain (mirrors
 * loan-registry-contract / ownership-registry-contract):
 *   - verify    ← Ed25519. Default: BUNDLED tweetnacl (runs under XS/SES). A `verifier` may override.
 *   - publish   ← `chainStorage` (one child node per post → the projection).
 *   - ownerKeyOf ← the CURRENT owner key of an account, via the account ownership registry (so post
 *                  ownership + its authorizations ride through guardian key recovery). Identity if absent.
 *   - lienOf    ← the loan registry's `getLien`, so `transferPost` refuses to move a LIENED post out from
 *                 under its loan. () => null if absent (no lien system wired → transfers unconstrained).
 *
 * privateArgs: { storageNode, verifier?, ownership?: { getState }, loans?: { getLien } }
 */
import { Far, E } from '@endo/far';
import nacl from './tweetnacl.js';
import { makePostRegistry } from './post-registry.js';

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
  const { verifier, ownership, loans, storageNode } = privateArgs;
  const verify = verifier
    ? (pub, msg, sig) => E(verifier).verify(pub, msg, sig)
    : (pub, msg, sig) => { try { return nacl.sign.detached.verify(msg, b64uToBytes(sig), b64uToBytes(pub)); } catch { return false; } };
  const ownerKeyOf = ownership
    ? async (id) => { const s = await E(ownership).getState({ accountId: id }); return s ? s.owner : null; }
    : (id) => id;
  const lienOf = loans ? (postId) => E(loans).getLien({ postId }) : () => null;

  const publish = async (postId, view) => {
    const child = await E(storageNode).makeChildNode(String(postId).replace(/[^a-zA-Z0-9_-]/g, '_'));
    await E(child).setValue(JSON.stringify(view));
  };

  const reg = makePostRegistry({ verify, publish, ownerKeyOf, lienOf });

  const handleOp = async (op, a) => {
    switch (op) {
      case 'registerPost': return reg.registerPost(a);
      case 'transferPost': return reg.transferPost(a);
      default: return { ok: false, reason: `unknown op ${op}` };
    }
  };

  const publicFacet = Far('PostRegistry', {
    registerPost: (a) => reg.registerPost(a),
    transferPost: (a) => reg.transferPost(a),
    postOwner: (a) => reg.postOwner(a),
    ownsAll: (account, postIds) => reg.ownsAll(account, postIds),
    makePostInvitation: () =>
      zcf.makeInvitation(
        async (seat, offerArgs) => {
          seat.exit();
          const a = offerArgs?.payload ? JSON.parse(offerArgs.payload) : (offerArgs ?? {});
          return harden(await handleOp(a.op, a));
        },
        'moimoi-post',
      ),
  });

  return harden({ publicFacet });
};
harden(start);
