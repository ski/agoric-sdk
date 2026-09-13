// @ts-check
/**
 * The ownership/governance registry as an Agoric contract (ADR 0006 S3/S4) — property on consensus.
 *
 * Wraps the proven `makeOwnershipRegistry` logic, sourcing its three capabilities from the chain:
 *   - now   ← the chain timer (`timerService`), resolved per time-dependent call;
 *   - publish ← `chainStorage` (one child node per account → the public, tamper-evident projection);
 *   - verify ← Ed25519. By default a BUNDLED pure-JS verifier (vendored tweetnacl — a single, self-
 *     contained, dependency-free file with its own SHA-512, so it bundles + runs under XS/SES where there is
 *     no WebCrypto). A `verifier` may be injected to override (the Node proof injects a WebCrypto one). The
 *     passkey signs with WebCrypto; the contract verifies with tweetnacl — the cross-impl of production.
 *
 * No Zoe issuers/assets — authority is a signature from the owner/guardians, not a held seat. The public
 * facet is openly callable precisely because every mutation is signature-gated inside the registry.
 *
 * privateArgs: { timerService, storageNode, verifier? : { verify(pubB64u, msgBytes, sigB64u) } }
 */
import { E } from '@endo/far';
import { M } from '@agoric/store';
import { provideDurableMapStore, prepareExo } from '@agoric/vat-data';
import nacl from './tweetnacl.js';
import { makeOwnershipRegistry } from './ownership-registry.js';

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
// bytes -> base64url (no padding), pure-JS for XS/SES — used to encode the guardian-set hash commitment.
const bytesToB64u = (bytes) => {
  let out = '', i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63];
  }
  const rem = bytes.length - i;
  if (rem === 1) { const n = bytes[i] << 16; out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63]; }
  else if (rem === 2) { const n = (bytes[i] << 16) | (bytes[i + 1] << 8); out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63]; }
  return out;
};

export const start = async (zcf, privateArgs, baggage) => {
  const { verifier, timerService, storageNode } = privateArgs;
  // default: bundled tweetnacl Ed25519 (runs in XS) — passkey-signed (WebCrypto) sigs verify here. Injected
  // verifier overrides (the Node proof). verify throws on malformed input → normalise to false.
  const verify = verifier
    ? (pub, msg, sig) => E(verifier).verify(pub, msg, sig)
    : (pub, msg, sig) => { try { return nacl.sign.detached.verify(msg, b64uToBytes(sig), b64uToBytes(pub)); } catch { return false; } };

  const publish = async (accountId, view) => {
    const child = await E(storageNode).makeChildNode(String(accountId).replace(/[^a-zA-Z0-9_-]/g, '_'));
    await E(child).setValue(JSON.stringify(view));
  };
  const nowMs = async () => {
    const t = await E(timerService).getCurrentTimestamp();
    return Number(t && typeof t === 'object' ? t.absValue : t);
  };

  // guardian-set commitment (ADR 0013/0014 privacy Phase 2): tweetnacl SHA-512 → b64url. The contract
  // publishes only this commitment + count + threshold, never the guardian pubkeys.
  const hash = async (bytes) => bytesToB64u(nacl.hash(bytes));
  // ADR 0074 §20 (#90) — SCALE + UPGRADE-DURABLE: subjects live in a DURABLE big-map store held in `baggage`, so they
  // (a) page to disk (millions of accounts+feeds never sit in the vat heap) AND (b) survive a contract UPGRADE
  // (a virtual store survives snapshots but is lost on upgrade). `provideDurableMapStore` is get-or-create: the first
  // incarnation makes it, an upgraded one re-attaches the SAME store. Adapt its init-vs-set + hardened values to the
  // registry's plain get/set interface.
  const subjects = provideDurableMapStore(baggage, 'ownershipSubjects');
  const store = {
    get: (k) => (subjects.has(k) ? subjects.get(k) : undefined),
    set: (k, v) => (subjects.has(k) ? subjects.set(k, harden(v)) : subjects.init(k, harden(v))),
  };
  const reg = makeOwnershipRegistry({ verify, publish, hash, store });

  // dispatch a signed op (the signature in the args is the authority — the tx submitter is irrelevant, so
  // the platform can sponsor-submit on anyone's behalf). Time-dependent ops get the chain timestamp.
  const handleOp = async (op, a) => {
    switch (op) {
      case 'register': return reg.register(a);
      case 'setGuardians': return reg.setGuardians(a);
      case 'setProvider': return reg.setProvider(a);
      case 'rotateByOwner': return reg.rotateByOwner(a);
      case 'rotateViaGuardians': return reg.rotateViaGuardians(a);
      case 'proposeTransfer': return reg.proposeTransfer({ ...a, now: await nowMs() });
      case 'cancelTransfer': return reg.cancelTransfer(a);
      case 'finalizeTransfer': return reg.finalizeTransfer({ ...a, now: await nowMs() });
      default: return { ok: false, reason: `unknown op ${op}` };
    }
  };

  // ADR 0074 §20 (#90) — the public facet is a DURABLE EXO (not a plain Far), so the reference agoricNames holds
  // survives a contract upgrade. A permissive guard (any args → any return) — every mutation is signature-gated
  // INSIDE the registry, so the guard is only the exo's method allowlist. Behavior re-binds to the new incarnation's
  // `reg` (over the same durable store) on upgrade; the exo identity + the data persist.
  const anyM = M.call().rest(M.any()).returns(M.any());
  const RegistryI = M.interface('OwnershipRegistry', {
    register: anyM, setGuardians: anyM, setProvider: anyM, rotateByOwner: anyM, rotateViaGuardians: anyM,
    proposeTransfer: anyM, cancelTransfer: anyM, finalizeTransfer: anyM, getState: anyM, makeGovernanceInvitation: anyM,
  });
  const publicFacet = prepareExo(baggage, 'OwnershipRegistry', RegistryI, {
    // direct methods — for in-vat callers (and the Zoe proof). Off-chain callers use the invitation below.
    register: (a) => reg.register(a),
    setGuardians: (a) => reg.setGuardians(a),
    setProvider: (a) => reg.setProvider(a),
    rotateByOwner: (a) => reg.rotateByOwner(a),
    rotateViaGuardians: (a) => reg.rotateViaGuardians(a),
    proposeTransfer: async (a) => reg.proposeTransfer({ ...a, now: await nowMs() }),
    cancelTransfer: (a) => reg.cancelTransfer(a),
    finalizeTransfer: async (a) => reg.finalizeTransfer({ ...a, now: await nowMs() }),
    getState: (a) => reg.getState(a),
    // OFF-CHAIN WRITE PATH: a smart wallet executes this no-payment invitation. Authority is the signature
    // inside the op, so the platform wallet can submit it for the user (sponsored). The op is carried as a
    // single JSON-string `payload` (avoids per-field smallcaps string-escaping for arbitrary b64url
    // sigs/pubs); a direct `{ op, ...args }` is also accepted (the in-process Zoe proof). The result
    // surfaces in the wallet's vstorage offer record.
    makeGovernanceInvitation: () =>
      zcf.makeInvitation(
        async (seat, offerArgs) => {
          seat.exit();
          // ROBUSTNESS (chain-wedge fix): the offer RESULT must ALWAYS settle. A throw here (bad op, harden of a
          // non-passable result, a rejected publish) would otherwise leave the result pending — and since every
          // registry/loan/royalty op funnels through ONE shared faucet wallet, one unsettled offer freezes that
          // wallet vat and stalls EVERY subsequent op. Catch everything → a passable {ok:false} so the wallet
          // always gets a result and moves on.
          try {
            const a = offerArgs?.payload ? JSON.parse(offerArgs.payload) : (offerArgs ?? {});
            return harden(await handleOp(a.op, a)); // result crosses the seat boundary
          } catch (err) {
            return harden({ ok: false, reason: `handler error: ${err && err.message ? err.message : String(err)}` });
          }
        },
        'moimoi-governance',
      ),
  });

  return harden({ publicFacet });
};
harden(start);
