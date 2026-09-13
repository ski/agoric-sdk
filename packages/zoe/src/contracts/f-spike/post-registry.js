// @ts-check
/**
 * post-registry — per-post OWNERSHIP on consensus (ADR 0011, the registry extension lending needs).
 *
 * The account ownership registry (spike e) answers "who owns this ACCOUNT". This answers "who owns this
 * POST" — promoting a post to a first-class owned, transferable, LIENABLE object, which is what lets a single
 * post (not the whole identity) be collateral. Two integrations make it load-bearing for lending:
 *
 *   1. It BACKS the loan's collateral check: `ownsAll(account, posts)` is the real source for the loan
 *      registry's injected `eligible` — you can only pledge posts this account actually owns (and a post that
 *      doesn't exist has no owner, so it can never be pledged — the governing principle, structurally).
 *   2. It CONSULTS liens before moving ownership: `transferPost` refuses while the post is liened (injected
 *      `lienOf(postId)` ← the loan registry's `getLien`). This is the other half of the recovery guarantee —
 *      the borrower cannot sell/move a pledged post out from under the loan; combined with spike f's
 *      account-bound liens (which survive key rotation), there is no path by which collateral escapes a loan.
 *
 * Ownership is by ACCOUNT id, and authorization resolves the account's CURRENT owner key via `ownerKeyOf`
 * (the account ownership registry) — so post ownership rides through guardian key recovery unchanged. Crypto
 * (`verify`), `ownerKeyOf`, `lienOf`, and `publish` are injected, mirroring the other registries.
 *
 * Injected:
 *   verify(pubB64u, msgBytes, sigB64u) -> Promise<boolean>
 *   ownerKeyOf(accountId) -> currentOwnerPubKey | null         (default: identity — the account IS its key)
 *   lienOf(postId) -> loanId | null                            (default: () => null — no lien system wired)
 *   publish(postId, view) -> void
 */

const te = new TextEncoder();
const canon = (v) => {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  return JSON.stringify(v);
};

export const makePostRegistry = ({ verify, publish, ownerKeyOf = (id) => id, lienOf = () => null }) => {
  /** @type {Map<string, { owner: string, seq: number }>} */
  const posts = new Map();
  // in-vat truth + the AUTHORIZED method-return: the owner (who signed the op) sees their own post's owner.
  const view = (p) => ({ owner: p.owner, seq: p.seq });
  // PUBLIC projection (ADR 0013/0014 privacy Phase 2): the ownership graph (post → owner) is a leak — it must
  // NOT land on the public ledger. Only `seq` (existence + version) is published; the owner lives ONLY in the
  // contract heap, where `ownsAll`/eligibility read it. We deliberately do NOT publish a hash commitment of the
  // owner: a single account id is brute-forceable (the account space is enumerable), so a bare commit would be
  // privacy THEATER. A genuinely-hiding commitment needs a client-held salt — that arrives with Phase 3
  // (selective disclosure), which owns the client side. Until then, the honest move is to omit it.
  const publicView = (p) => ({ seq: p.seq });
  const save = async (id, p) => { posts.set(id, p); if (publish) await publish(id, publicView(p)); };
  const opBytes = (postId, seq, op, args) => te.encode(canon({ accountId: postId, seq, op, args }));
  const sigOk = (pub, postId, seq, op, args, sig) => verify(pub, opBytes(postId, seq, op, args), sig);
  const ok = (p) => ({ ok: true, state: view(p) });
  const err = (reason) => ({ ok: false, reason });

  return {
    /**
     * Register ownership of a post to `owner` (an account id), self-signed by that account's current key
     * (proof of possession). First-claim per postId. (On-chain the compose path registers the post to its
     * author, gated by the author-cap — this records the resulting ownership claim.)
     */
    async registerPost({ postId, owner, sig }) {
      if (posts.has(postId)) return err('post already registered');
      const k = await ownerKeyOf(owner);
      if (!k) return err('owner must be a registered account');
      if (!(await sigOk(k, postId, 0, 'registerPost', { owner }, sig))) return err('bad signature');
      const p = { owner, seq: 1 };
      await save(postId, p);
      return ok(p);
    },

    /**
     * Transfer a post to another account. The current owner signs (current key, via ownerKeyOf). REFUSED
     * while the post is liened — a pledged post cannot be moved out from under its loan (the rug-prevention).
     */
    async transferPost({ postId, to, by, sig }) {
      const p = posts.get(postId); if (!p) return err('no such post');
      if (by !== p.owner) return err('only the current owner may transfer');
      if (await lienOf(postId)) return err('post is liened — cannot transfer until the loan is redeemed/settled');
      const k = await ownerKeyOf(by);
      if (!k) return err('owner account has no current owner key');
      if (!(await sigOk(k, postId, p.seq, 'transferPost', { to }, sig))) return err('bad signature');
      p.owner = to; p.seq++;
      await save(postId, p);
      return ok(p);
    },

    /** Who owns a post (the account id), or null. */
    postOwner({ postId }) { const p = posts.get(postId); return p ? p.owner : null; },
    /** Does `account` own EVERY post in the list? (The loan registry's `eligible` is exactly this.) */
    ownsAll(account, postIds) { return postIds.length > 0 && postIds.every((id) => posts.get(id)?.owner === account); },
  };
};
