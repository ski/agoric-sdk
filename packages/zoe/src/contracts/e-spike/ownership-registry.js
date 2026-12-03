// @ts-check
/**
 * ownership-registry — the PROPERTY + GOVERNANCE layer on consensus (ADR 0006 S3/S4).
 *
 * ADR 0006's substrate (c) says: high-volume social caps stay off-chain as signed delegations (D1-
 * projected); only PROPERTY — who owns an account, its recovery guardians, pending timelocked transfers,
 * key rotations — goes on consensus. This is that registry. It is what makes "the operator cannot seize
 * alice's account" actually TRUE: ownership lives here, on-chain, not in a D1 row anyone with the database
 * could rewrite. The registry publishes each account's state to chain storage, so anyone can verify it and
 * the operator can neither forge nor hide a change.
 *
 * Every mutation is authorized by an Ed25519 signature from the OWNER or a GUARDIAN over the operation,
 * bound to the account and the current sequence number (replay-proof). The registry is the only writer and
 * it only writes what a key signed. The governance transitions mirror src/governance.ts (the same rules,
 * here enforced on consensus): guardian-threshold recovery + timelocked, cancelable transfer.
 *
 * Crypto is INJECTED (`verify`) so the same logic runs in plain Node (WebCrypto) for the spike test and in
 * the Agoric contract VM (a bundled pure-JS Ed25519) at deploy — the contract logic is what we prove here.
 *
 * Injected:
 *   verify(pubB64u, msgBytes, sigB64u) -> Promise<boolean>   (Ed25519 verification)
 *   publish(accountId, stateView) -> void                    (write to chain storage; the projection)
 *
 * Time is passed PER CALL (`now`, ms) by the time-dependent methods, not injected — so the on-chain
 * wrapper can resolve it from the async chain timer before delegating, while the Node test passes a clock.
 */

const te = new TextEncoder();

/** Deterministic, recursive, sorted-key serialization — the exact bytes a signer signs. */
const canon = (v) => {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  return JSON.stringify(v);
};

export const makeOwnershipRegistry = ({ verify, publish, hash, store }) => {
  // ADR 0074 §20 — SCALE: the subject store is INJECTED. In the contract it is a durable/virtual big-map store
  // (`makeScalarBigMapStore`) that PAGES to disk, so millions of subjects never sit in the vat heap; in the Node
  // logic-test it defaults to a plain Map. The registry only needs get(id)->val|undefined + set(id,val) (insert or
  // update); the contract adapts the big-map's init-vs-set to that. Because a big-map's stored values are HARDENED,
  // every op below reconstructs a fresh record (`{...a, …}`) and sets it — never mutates in place.
  /** @type {{ get(id: string): any, set(id: string, v: any): void }} */
  const accounts = store ?? new Map();

  // #274 Tier 2c — bounded succession history: mirrors src/governance.ts's Succession/supersede exactly (the
  // pure-logic model this contract is authoritative for). `a.succession` is `undefined` on any account record
  // created before this upgrade — durable big-map entries are never migrated in place, so every read guards
  // with `?? []` rather than assuming the field exists.
  const MAX_SUCCESSION = 16;
  const supersede = (a, capsCommit) => [...(a.succession ?? []), { pub: a.owner, untilSeq: a.seq + 1, capsCommit: capsCommit ?? null }].slice(-MAX_SUCCESSION);

  // in-vat truth (full guardians) — for method return values + in-vat reads (e.g. lending's ownerKeyOf needs owner).
  const view = (a) => ({ owner: a.owner, guardians: [...a.guardians], threshold: a.threshold, pending: a.pending ? { ...a.pending } : null, provider: a.provider ?? null, succession: [...(a.succession ?? [])], seq: a.seq });

  // PUBLIC projection (ADR 0013/0014, privacy Phase 2): the guardian PUBKEYS are the recovery graph — a
  // coercion/targeting vector — and are NEVER published to chain storage. The ledger carries only owner + a
  // hash COMMITMENT to the guardian set (tamper-evident) + count + threshold (all the owner's UI needs). The
  // pubkeys live only in contract heap, where they verify guardian signatures.
  const guardiansCommit = async (guardians) =>
    guardians.length && hash ? await hash(te.encode(canon([...guardians].sort()))) : null;
  const publicView = async (a) => ({
    owner: a.owner,
    guardiansCommit: await guardiansCommit(a.guardians),
    guardianCount: a.guardians.length,
    threshold: a.threshold,
    pending: a.pending ? { ...a.pending } : null,
    // PUBLIC by design (ADR 0035 §mechanism): the currentProvider pointer is the resolution target — clients
    // resolve a stable identity to the node that serves it now. Unlike guardians, it's meant to be read by all.
    provider: a.provider ?? null,
    // #274 Tier 2c — PUBLIC, unlike the guardian set: a superseded owner key was ITSELF the public `owner`
    // while current, so revealing it later leaks nothing new. Any reader (not just the account holder) needs
    // this to verify old content: `authorityOf` (src/governance.ts) checks a presented chain's root issuer
    // against this array off-chain, re-hashing the caller-supplied cap-id set against `capsCommit` here.
    succession: (a.succession ?? []).map((s) => ({ ...s })),
    seq: a.seq,
  });
  // await publishing so a method only reports success once its (redacted) state is committed to the projection
  const save = async (id, a) => { accounts.set(id, a); if (publish) await publish(id, await publicView(a)); };

  // the message a signer must produce: binds account + current seq (anti-replay) + op + args
  const opBytes = (accountId, seq, op, args) => te.encode(canon({ accountId, seq, op, args }));
  const sigOk = (pub, accountId, seq, op, args, sig) => verify(pub, opBytes(accountId, seq, op, args), sig);

  const get = (accountId) => accounts.get(accountId);
  const ok = (a) => ({ ok: true, state: view(a) });
  const err = (reason) => ({ ok: false, reason });

  return {
    /** First registration: the owner self-signs (proof of possession) over seq 0. */
    async register({ accountId, ownerPub, sig }) {
      // IDEMPOTENT (chain-wedge fix): a re-register by the SAME owner is a clean no-op success — it does NO work
      // and NO publish, so it settles instantly and can never hang the wallet. (The platform's lazy
      // `ensureLenderRegistered` can race and re-submit; this makes that harmless.) A DIFFERENT owner trying to
      // register an existing account still fails — you cannot hijack a registration.
      const existing = get(accountId);
      if (existing) return existing.owner === ownerPub ? { ok: true, already: true, state: view(existing) } : err('already registered');
      if (!(await sigOk(ownerPub, accountId, 0, 'register', { ownerPub }, sig))) return err('bad signature');
      const a = { owner: ownerPub, guardians: [], threshold: 0, pending: null, provider: null, succession: [], seq: 1 };
      await save(accountId, a);
      return ok(a);
    },

    /** ADR 0035 §mechanism — the owner re-points where @account is served. Owner-signed over {provider} at the
     *  current seq (replay-proof), published to consensus — so the pointer is NOT a D1 field the operator can
     *  rewrite. On a chain the operator doesn't solely validate, this is the un-censorable exit pointer; in dev
     *  (sole validator) it is advisory, but the MECHANISM — owner authority, consensus projection — is here. */
    async setProvider({ accountId, provider, by, sig }) {
      const a = get(accountId); if (!a) return err('no such account');
      if (by !== a.owner) return err('only the owner may set the provider');
      if (typeof provider !== 'string' || !provider) return err('provider must be a non-empty string');
      if (!(await sigOk(by, accountId, a.seq, 'setProvider', { provider }, sig))) return err('bad signature');
      const u = { ...a, provider, seq: a.seq + 1 };
      await save(accountId, u);
      return ok(u);
    },

    /** Owner sets/updates the recovery guardian set + threshold (opt-in, ADR 0007 progressive). */
    async setGuardians({ accountId, guardians, threshold, by, sig }) {
      const a = get(accountId); if (!a) return err('no such account');
      if (by !== a.owner) return err('only the owner may set guardians');
      if (!(await sigOk(by, accountId, a.seq, 'setGuardians', { guardians, threshold }, sig))) return err('bad signature');
      if (threshold < 1 || threshold > guardians.length) return err('threshold must be 1..guardian count');
      if (new Set(guardians).size !== guardians.length) return err('guardians must be distinct');
      const u = { ...a, guardians: [...guardians], threshold, seq: a.seq + 1 };
      await save(accountId, u);
      return ok(u);
    },

    /** Owner-initiated key rotation (routine hygiene). #274 Tier 2c — `capsCommit` (optional, default null)
     *  is SIGNED (part of the op's canon), so a submitter relaying this on the owner's behalf cannot forge or
     *  alter what the outgoing key is grandfathered for. `null` grandfathers nothing — the honest default
     *  while nothing in this codebase yet enumerates "the caps this key has issued" to hash (see
     *  src/governance.ts's rotateByOwner for the full rationale; this mirrors it exactly). */
    async rotateByOwner({ accountId, newOwner, by, sig, capsCommit }) {
      const a = get(accountId); if (!a) return err('no such account');
      if (by !== a.owner) return err('only the owner may rotate');
      const cc = capsCommit ?? null;
      if (!(await sigOk(by, accountId, a.seq, 'rotateByOwner', { newOwner, capsCommit: cc }, sig))) return err('bad signature');
      const u = { ...a, owner: newOwner, succession: supersede(a, cc), seq: a.seq + 1 };
      await save(accountId, u);
      return ok(u);
    },

    /** Recovery: M-of-N guardians rotate to a new key (e.g. recovered via Shamir on a new device). Each
     *  approval is a guardian's signature over the same op+seq; clears any pending transfer a thief began. */
    async rotateViaGuardians({ accountId, newOwner, approvals }) {
      const a = get(accountId); if (!a) return err('no such account');
      if (a.threshold < 1) return err('no recovery configured');
      const valid = new Set();
      for (const { pub, sig } of approvals) {
        if (a.guardians.includes(pub) && (await sigOk(pub, accountId, a.seq, 'rotateViaGuardians', { newOwner }, sig))) valid.add(pub);
      }
      if (valid.size < a.threshold) return err(`need ${a.threshold} guardian approvals, got ${valid.size}`);
      // #274 Tier 2c — the theft/loss path: grandfathers NOTHING (capsCommit: null), by construction — see
      // src/governance.ts's rotateViaGuardians for the full rationale; this mirrors it exactly.
      const u = { ...a, owner: newOwner, pending: null, succession: supersede(a, null), seq: a.seq + 1 };
      await save(accountId, u);
      return ok(u);
    },

    /** Propose an ownership transfer; it finalizes only after `delayMs` (the coercion window). `now` (ms) is
     *  supplied by the caller (the chain timer on-chain). */
    async proposeTransfer({ accountId, to, delayMs, by, sig, now }) {
      const a = get(accountId); if (!a) return err('no such account');
      if (by !== a.owner) return err('only the owner may transfer');
      if (!(await sigOk(by, accountId, a.seq, 'proposeTransfer', { to, delayMs }, sig))) return err('bad signature');
      if (delayMs <= 0) return err('transfer must be timelocked');
      if (a.pending) return err('a transfer is already pending');
      const u = { ...a, pending: { to, finalizeAt: now + delayMs }, seq: a.seq + 1 };
      await save(accountId, u);
      return ok(u);
    },

    /** Cancel a pending transfer — owner OR any guardian, within the window (the coercion escape hatch). */
    async cancelTransfer({ accountId, by, sig }) {
      const a = get(accountId); if (!a) return err('no such account');
      if (!a.pending) return err('no pending transfer');
      if (by !== a.owner && !a.guardians.includes(by)) return err('only the owner or a guardian may cancel');
      if (!(await sigOk(by, accountId, a.seq, 'cancelTransfer', {}, sig))) return err('bad signature');
      const u = { ...a, pending: null, seq: a.seq + 1 };
      await save(accountId, u);
      return ok(u);
    },

    /** Finalize once the timelock elapsed (anyone may trigger — the delay already gave the cancel window).
     *  `now` (ms) supplied by the caller (the chain timer on-chain). */
    async finalizeTransfer({ accountId, now }) {
      const a = get(accountId); if (!a) return err('no such account');
      if (!a.pending) return err('no pending transfer');
      if (now < a.pending.finalizeAt) return err('timelock has not elapsed');
      // #274 Tier 2c — a SALE: the seller's key must not keep speaking for what they sold. Never grandfathered
      // — see src/governance.ts's finalizeTransfer for the full rationale; this mirrors it exactly.
      const u = { ...a, owner: a.pending.to, pending: null, succession: supersede(a, null), seq: a.seq + 1 };
      await save(accountId, u);
      return ok(u);
    },

    /** Read the published state (the projection anyone can verify). */
    getState({ accountId }) {
      const a = get(accountId);
      return a ? view(a) : null;
    },
  };
};
