// @ts-check
/**
 * loan-registry — lending against capabilities as a USUFRUCT (antichresis), on consensus (ADR 0011).
 *
 * The lien + loan lifecycle that makes "pawn an income-bearing capability, redeem it at a fixed point" real
 * WITHOUT ever encumbering a person. It is built to the governing principle of ADR 0011:
 *
 *     CAPABILITIES ENCUMBER PROPERTY, NEVER PERSONS.
 *
 * Concretely, that principle shows up here as four structural facts, not policies:
 *   1. Collateral is EXISTING property only. `eligible(borrower, collateral)` is injected and MUST reject
 *      anything that does not already exist and is not owned by the borrower — you cannot lien a post that
 *      has not been authored (a future post has no id to pledge). The registry additionally refuses to lien
 *      anything already liened (no double-pledge).
 *   2. There is NO seizure operation. Search this file: there is no method that transfers a borrower's
 *      collateral to the lender. Default cannot exist as "lender takes the asset", because no such verb is
 *      defined. Default is FINANCIAL: the lender keeps receiving the collateral's income until made whole.
 *   3. The borrower's exit is inviolable. Nothing here can compel the borrower to act. They may always
 *      redeem (cure), and they may always simply walk away — the lender's recourse is bounded to the income
 *      of the EXISTING pledged property, never the borrower's future labor.
 *   4. The lender holds income, not the object. This registry tracks liens + the loan lifecycle; the money
 *      (principal out, income redirected to the lender) lives at the payment layer (the Zoe loan contract +
 *      the royalty-split payout hook), which calls `creditIncome` as real income flows.
 *
 * Crypto is INJECTED (`verify`) so the same logic runs in plain Node (WebCrypto) for the spike test and in
 * the Agoric contract VM (bundled pure-JS Ed25519) at deploy — mirroring ownership-registry. `eligible` and
 * `publish` are injected too. Time is passed PER CALL (`now`, ms), resolved from the chain timer on-chain.
 *
 * Injected:
 *   verify(pubB64u, msgBytes, sigB64u) -> Promise<boolean>          (Ed25519 verification)
 *   eligible(borrowerPub, collateral[]) -> Promise<boolean>        (each post EXISTS + is owned by borrower)
 *   publish(loanId, loanView) -> void                              (chain-storage projection)
 */

const te = new TextEncoder();

/** Deterministic, recursive, sorted-key serialization — the exact bytes a signer signs (matches ownership-registry + the client). */
const canon = (v) => {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  return JSON.stringify(v);
};

export const makeLoanRegistry = ({ verify, eligible, publish, ownerKeyOf = (id) => id }) => {
  // `ownerKeyOf(accountId) -> currentOwnerPubKey` resolves a party to the key that is owner RIGHT NOW (via
  // the ownership registry on-chain). This is what makes the lien bind the ACCOUNT, not a key: a guardian
  // recovery rotates the key, and the borrower's NEW key can redeem while the lien rode straight through the
  // rotation untouched (it is keyed by post, never by key). Default is identity (the account IS its key) so
  // the standalone logic/contract tests need no ownership registry.
  /** @type {Map<string, { borrower: string, lender: string, collateral: string[], principal: number, fee: number, dueAt: number, recovered: number, status: 'active'|'redeemed'|'settled'|'defaulted', seq: number }>} */
  const loans = new Map();
  /** postId -> loanId — a post is in at most ONE active lien (no double-pledge). */
  const liens = new Map();

  const owed = (a) => a.principal + a.fee;
  // in-vat truth (full terms) — for method returns + getLoan, which the contract-side redirect reads in-vat
  // (lender/collateral) to route a liened post's income. NEVER published.
  const view = (a) => ({ borrower: a.borrower, lender: a.lender, collateral: [...a.collateral], principal: a.principal, fee: a.fee, owed: owed(a), dueAt: a.dueAt, recovered: a.recovered, status: a.status, seq: a.seq });
  // PUBLIC projection (ADR 0013/0014 private-lien): keyed by a RANDOM loanId, carries ONLY the anonymous status
  // + the client-SEALED terms blob (opaque {eph,nonce,ct}). No borrower, lender, collateral, or cleartext terms —
  // peers + the ledger see nothing linkable. The borrower fetches by their (re-derivable) loanId and decrypts.
  // seq is published too (an anonymous counter — no borrower/terms) so the borrower can sign a redeem against
  // the current seq without a separate read path.
  const publishedView = (a) => ({ status: a.status, seq: a.seq, sealed: a.sealed ?? null });
  const save = async (id, a) => { loans.set(id, a); if (publish) await publish(id, publishedView(a)); };

  // the message a signer must produce: binds loanId + seq (anti-replay) + op + args (matches ownership-registry)
  const opBytes = (loanId, seq, op, args) => te.encode(canon({ accountId: loanId, seq, op, args }));
  const sigOk = (pub, loanId, seq, op, args, sig) => verify(pub, opBytes(loanId, seq, op, args), sig);

  const get = (loanId) => loans.get(loanId);
  const ok = (a) => ({ ok: true, state: view(a) });
  const err = (reason) => ({ ok: false, reason });

  // ── ADR 0022 §4: THE NO-REHYPOTHECATION LINE (load-bearing) ──
  // A claim is tradable but NOT re-pledgeable: you may SELL your lender-position, you may never borrow against
  // it to buy more claims. That is the one line between a liquidity layer and 2008 — leverage + rehypothecation
  // stacking claims on claims until a small move cascades. Absent leverage a content-claim market is
  // self-limiting (bounded total, no contagion). Enforced HERE at the contract, by name, not left to the
  // accident that claim-ids and post-ids occupy different namespaces: a collateral id that is itself a known
  // loan (i.e. a claim on a position) — or wears a claim:/loan: label — can never become collateral.
  const noRehypothecation = (collateral) => {
    for (const id of collateral) {
      if (loans.has(id)) return `cannot pledge a claim as collateral: ${id} (no rehypothecation, ADR 0022 §4)`;
      if (/^(claim|loan):/.test(String(id))) return `cannot pledge a claim as collateral: ${id} (no rehypothecation, ADR 0022 §4)`;
    }
    return null;
  };

  // ── ADR 0028: standing trade mandates (attenuated caps the Aegis exercises for its patron) ──
  // A mandate is a cap-model SignedCap chain [patron value-root → … → Aegis] carrying `trade` + signed caveats
  // {scope:[{claimId,floor}], totalCap} under an expiry. We verify the SAME canonical bytes cap-model signs
  // (`canon` here == its `stable`), so no second crypto stack. Accounting + revocation live here, keyed by the
  // patron pub + the leaf's SIGNED nonce — re-keying to reset spend would break the leaf signature.
  /** @type {Map<string, { spent: number, revoked: boolean }>} */
  const mandates = new Map();
  const mandateKey = (patronPub, leaf) => `${patronPub}:${leaf.claims.nonce}`;
  const capMsg = (cl) => { // the exact bytes cap-model signed for one link (cav included only if present)
    const o = { aud: cl.aud, can: [...cl.can], exp: cl.exp, iss: cl.iss, nonce: cl.nonce, prt: cl.prt, sub: cl.sub };
    if (cl.cav != null) o.cav = cl.cav;
    return te.encode(canon(o));
  };
  const capTerms = (cav) => {
    if (!cav || !Array.isArray(cav.scope)) return null;
    return { scope: cav.scope.map((e) => ({ claimId: String(e.claimId), floor: Number(e.floor) })), totalCap: Number(cav.totalCap ?? 0) };
  };
  // Verify a cap-model chain: each link's sig over its own canonical, root self-issued, each child issued by the
  // parent's holder, rights ⊆ parent, subject preserved. Authority rests on the sig + iss/aud chain; the prt/id
  // is a presented-consistency check (no sha256 in-vat, so the content-address isn't recomputed — a forged id
  // grants nothing the keys don't, since the root sig is the anchor).
  const verifyCapChain = async (chain, now) => {
    if (!Array.isArray(chain) || !chain.length) return err('empty chain');
    for (let i = 0; i < chain.length; i++) {
      const c = chain[i].claims;
      if (!(await verify(c.iss, capMsg(c), chain[i].sig))) return err(`link ${i}: bad signature`);
      if (c.exp !== null && c.exp < now) return err(`link ${i}: expired`);
      if (i === 0) { if (c.prt !== null) return err('root has a parent'); }
      else {
        const p = chain[i - 1];
        if (c.prt !== p.id) return err(`link ${i}: parent mismatch`);
        if (c.iss !== p.claims.aud) return err(`link ${i}: issuer does not hold parent`);
        if (!c.can.every((x) => p.claims.can.includes(x))) return err(`link ${i}: rights escalation`);
        if (c.sub !== p.claims.sub) return err(`link ${i}: subject changed`);
      }
    }
    return { ok: true, rootIssuer: chain[0].claims.iss, leaf: chain[chain.length - 1] };
  };
  // Verify a mandate authorizes the Aegis to trade `claimId` at `price`: chain + caveat attenuation (scope only
  // narrows, floor only rises, cap only falls, expiry only shortens) + the single-op scope/floor. Cumulative
  // spend is the caller's check against stored accounting.
  const verifyMandate = async (chain, { patronPub, claimId, price, now }) => {
    const r = await verifyCapChain(chain, now);
    if (!r.ok) return r;
    if (r.rootIssuer !== patronPub) return err('mandate not rooted in patron');
    const leaf = r.leaf.claims;
    if (leaf.sub !== `value:${patronPub}`) return err('wrong value subject');
    if (!leaf.can.includes('trade')) return err('mandate lacks trade right');
    for (let i = 1; i < chain.length; i++) {
      const child = capTerms(chain[i].claims.cav); if (!child) continue;
      const parent = capTerms(chain[i - 1].claims.cav);
      if (parent) {
        for (const s of child.scope) { const pp = parent.scope.find((x) => x.claimId === s.claimId); if (!pp) return err('widens scope'); if (s.floor < pp.floor) return err('lowers floor'); }
        if (child.totalCap > parent.totalCap) return err('raises cap');
      }
      const pe = chain[i - 1].claims.exp, ce = chain[i].claims.exp;
      if (pe !== null && (ce === null || ce > pe)) return err('extends expiry');
    }
    const terms = capTerms(leaf.cav);
    if (!terms) return err('no mandate terms');
    const entry = terms.scope.find((s) => s.claimId === claimId);
    if (!entry) return err('claim not in scope');
    if (Number(price) < entry.floor) return err('price below floor');
    return { ok: true, terms, leaf: r.leaf, aegisPub: leaf.aud };
  };
  // ── ADR 0029 P4: standing BORROW mandates (the pawn-side mirror of the trade mandate) ──
  // A borrow mandate is a cap-model chain [patron value-root → … → Aegis] carrying `borrow` + signed caveats
  // {scope:[postId], minPrincipal, maxFee, maxTermMs, totalBorrow} under an expiry. It lets the Aegis pawn within
  // the patron's limits while she sleeps — WITHOUT her key: the offer is signed by the AEGIS, and we trust it only
  // because this mandate proves she pre-authorized exactly these bounds. Accounting (cumulative borrow) lives
  // here, keyed by the patron + the leaf's SIGNED nonce, exactly like the trade-cap spend.
  /** @type {Map<string, { borrowed: number, revoked: boolean }>} */
  const borrows = new Map();
  const borrowTerms = (cav) => {
    if (!cav || !Array.isArray(cav.scope)) return null;
    return { scope: cav.scope.map(String), minPrincipal: Number(cav.minPrincipal ?? 0), maxFee: Number(cav.maxFee ?? 0), maxTermMs: Number(cav.maxTermMs ?? 0), totalBorrow: Number(cav.totalBorrow ?? 0) };
  };
  // Verify a borrow mandate authorizes the Aegis to pawn `postId` for `principal`/`fee`/`termMs`: chain + caveat
  // attenuation (scope only narrows, the principal-floor only rises, the fee/term caps only fall, the total only
  // falls, expiry only shortens) + the single-op bounds. Cumulative borrow is the caller's check against `borrows`.
  const verifyBorrowMandate = async (chain, { patronPub, postId, principal, fee, termMs, now }) => {
    const r = await verifyCapChain(chain, now);
    if (!r.ok) return r;
    if (r.rootIssuer !== patronPub) return err('mandate not rooted in patron');
    const leaf = r.leaf.claims;
    if (leaf.sub !== `value:${patronPub}`) return err('wrong value subject');
    if (!leaf.can.includes('borrow')) return err('mandate lacks borrow right');
    for (let i = 1; i < chain.length; i++) {
      const child = borrowTerms(chain[i].claims.cav); if (!child) continue;
      const parent = borrowTerms(chain[i - 1].claims.cav);
      if (parent) {
        for (const p of child.scope) if (!parent.scope.includes(p)) return err('widens scope');
        if (child.minPrincipal < parent.minPrincipal) return err('lowers principal floor');
        if (child.maxFee > parent.maxFee) return err('raises fee cap');
        if (child.maxTermMs > parent.maxTermMs) return err('raises term cap');
        if (child.totalBorrow > parent.totalBorrow) return err('raises total borrow');
      }
      const pe = chain[i - 1].claims.exp, ce = chain[i].claims.exp;
      if (pe !== null && (ce === null || ce > pe)) return err('extends expiry');
    }
    const terms = borrowTerms(leaf.cav);
    if (!terms) return err('no mandate terms');
    if (!terms.scope.includes(postId)) return err('post not in scope');
    if (Number(principal) < terms.minPrincipal) return err('principal below floor');
    if (Number(fee) > terms.maxFee) return err('fee above cap');
    if (Number(termMs) > terms.maxTermMs) return err('term above cap');
    return { ok: true, terms, leaf: r.leaf, aegisPub: leaf.aud };
  };

  const clearLiens = (a) => { for (const p of a.collateral) if (liens.get(p) === undefined || loans.has(liens.get(p))) liens.delete(p); };

  return {
    /**
     * Originate a loan. BOTH parties must consent (borrower pledges existing collateral; lender commits the
     * principal) — each signs the identical terms, bound to a fresh loanId. The collateral must be eligible
     * (exists + owned by borrower) and unliened. Liens the collateral and dates the loan. The principal
     * moves at the payment layer; this records the authorized lien + lifecycle.
     */
    async originate({ loanId, borrower, lender, collateral, principal, fee = 0, termMs, now, borrowerSig, lenderSig, sealed = null, lenderAddress = null }) {
      if (loans.has(loanId)) return err('loan id already used');
      if (!Array.isArray(collateral) || collateral.length === 0) return err('collateral required');
      if (new Set(collateral).size !== collateral.length) return err('collateral must be distinct');
      if (!(principal > 0)) return err('principal must be positive');
      if (!(fee >= 0)) return err('fee must be non-negative');
      if (!(termMs > 0)) return err('term must be positive (a redemption date)');
      const noRehypo = noRehypothecation(collateral); if (noRehypo) return err(noRehypo); // ADR 0022 §4
      const terms = { borrower, lender, collateral: [...collateral], principal, fee, termMs };
      const bk = await ownerKeyOf(borrower), lk = await ownerKeyOf(lender);
      if (!bk || !lk) return err('borrower and lender must be registered accounts');
      if (!(await sigOk(bk, loanId, 0, 'originate', terms, borrowerSig))) return err('bad borrower signature');
      if (!(await sigOk(lk, loanId, 0, 'originate', terms, lenderSig))) return err('bad lender signature');
      for (const p of collateral) if (liens.has(p)) return err(`already pledged: ${p}`); // no double-pledge
      if (!(await eligible(borrower, collateral))) return err('collateral not eligible (must exist and be owned by the borrower)');
      const a = { borrower, lender, collateral: [...collateral], principal, fee, dueAt: now + termMs, recovered: 0, status: /** @type {'active'} */ ('active'), seq: 1, sealed, lenderAddress };
      for (const p of collateral) liens.set(p, loanId);
      await save(loanId, a);
      return ok(a);
    },

    /** ADR 0029 — fill a lender-agnostic OFFER. The borrower pre-signs the terms WITHOUT naming a lender (op
     *  'offer', over {collateral, principal, fee, termMs, recipients, exp}, keyed by the offer nonce); the
     *  accepting lender signs an 'acceptOffer' binding themselves. loanId = the offer nonce, so the FIRST accept
     *  to land fills it and every later one hits 'offer already filled' / the no-double-pledge refusal —
     *  first-accept-wins with no manual revocation. Reuses every originate invariant. */
    async originateFromOffer({ offer, accept, now, lenderAddress = null, sealed = null, borrowMandate = null }) {
      if (!offer || !accept) return err('offer and accept required');
      const { nonce, borrower, collateral, principal, fee = 0, termMs, recipients, exp } = offer;
      const { lender } = accept;
      if (loans.has(nonce)) return err('offer already filled'); // first-accept-wins: loanId === nonce
      if (!Array.isArray(collateral) || collateral.length === 0) return err('collateral required');
      if (new Set(collateral).size !== collateral.length) return err('collateral must be distinct');
      if (!(principal > 0)) return err('principal must be positive');
      if (!(fee >= 0)) return err('fee must be non-negative');
      if (!(termMs > 0)) return err('term must be positive (a redemption date)');
      const noRehypoOffer = noRehypothecation(collateral); if (noRehypoOffer) return err(noRehypoOffer); // ADR 0022 §4
      if (!Array.isArray(recipients) || recipients.length === 0) return err('offer must name recipients');
      if (typeof exp === 'number' && now > exp) return err('offer expired');
      if (!recipients.includes(lender)) return err('lender not among the offer recipients');
      const bk = await ownerKeyOf(borrower), lk = await ownerKeyOf(lender);
      if (!bk || !lk) return err('borrower and lender must be registered accounts');
      // borrower pre-signed the LENDER-AGNOSTIC offer (no lender in the signed bytes — any recipient can fill it).
      // ADR 0030 P4 — `payoutAddress` (the borrower's fresh per-position payout, when the offer carries one) is part
      // of the SIGNED terms: a MITM that swaps it breaks this signature and the fill is rejected (lender refunded),
      // so the payout can only go where the borrower signed. Optional for back-compat (offers minted without a seed).
      const offerTerms = { collateral: [...collateral], principal, fee, termMs, recipients: [...recipients], exp, ...(offer.payoutAddress ? { payoutAddress: offer.payoutAddress } : {}) };
      // SIGNATURE OF THE OFFER. Two paths to the same trust:
      //   • DIRECT (no mandate): the borrower's OWN current owner key signed the offer (she was awake; ADR 0029 P1).
      //   • MANDATED (ADR 0029 P4): her AEGIS signed it, under a borrow mandate she pre-authorized. We verify the
      //     mandate is rooted in HER (the patron), carries `borrow`, the offer's terms sit within her caveats, and
      //     the cumulative borrow stays under her total — then trust the Aegis's signature. She never has to be
      //     online, and the Aegis can NEVER over-borrow, lengthen the term, or pawn a post she didn't name.
      let borrowKey = null;
      if (borrowMandate) {
        if (!Array.isArray(borrowMandate) || !borrowMandate[0]?.claims) return err('malformed borrow mandate');
        const patronPub = borrowMandate[0].claims.iss;
        if (patronPub !== bk) return err('borrow mandate not rooted in the borrower');
        for (const post of collateral) {
          const mr = await verifyBorrowMandate(borrowMandate, { patronPub, postId: post, principal, fee, termMs, now });
          if (!mr.ok) return err(`borrow mandate: ${mr.reason}`);
          borrowKey = mr; // same leaf for every post; keep the last for accounting
        }
        if (!(await sigOk(borrowKey.aegisPub, nonce, 0, 'offer', offerTerms, offer.sig))) return err('bad offer signature (aegis)');
        const key = `${bk}:${borrowKey.leaf.claims.nonce}`;
        const b = borrows.get(key) ?? { borrowed: 0, revoked: false };
        if (b.revoked) return err('borrow mandate revoked');
        if (b.borrowed + Number(principal) > borrowKey.terms.totalBorrow) return err('borrow mandate total exceeded');
        borrowKey._acctKey = key; borrowKey._acct = b; // commit after the fill succeeds
      } else {
        if (!(await sigOk(bk, nonce, 0, 'offer', offerTerms, offer.sig))) return err('bad offer signature');
      }
      // the accepting lender binds themselves to this offer's nonce. ADR 0030 P4 — `lenderPayout` (the lender's fresh
      // receive address, when present) is part of the SIGNED args, so a MITM that swaps it breaks this signature and
      // the fill is rejected (lender refunded). Optional for back-compat (accepts minted without a seed).
      if (!(await sigOk(lk, nonce, 0, 'acceptOffer', { lender, ...(accept.lenderPayout ? { lenderPayout: accept.lenderPayout } : {}) }, accept.sig))) return err('bad accept signature');
      for (const p of collateral) if (liens.has(p)) return err(`already pledged: ${p}`); // no double-pledge
      if (!(await eligible(borrower, collateral))) return err('collateral not eligible (must exist and be owned by the borrower)');
      const a = { borrower, lender, collateral: [...collateral], principal, fee, dueAt: now + termMs, recovered: 0, status: /** @type {'active'} */ ('active'), seq: 1, sealed, lenderAddress };
      for (const p of collateral) liens.set(p, nonce);
      await save(nonce, a);
      if (borrowKey) { borrowKey._acct.borrowed += Number(principal); borrows.set(borrowKey._acctKey, borrowKey._acct); } // commit the mandate spend only on success
      return ok(a);
    },

    /**
     * Redeem (the borrower's right, exercisable ANY time — including to cure a default). The borrower repays
     * `owed` (escrowed at the payment layer before this call); the liens lift and the collateral is wholly
     * the borrower's again. This is the inviolable exit in its happy form.
     */
    async redeem({ loanId, by, sig, now }) {
      const a = get(loanId); if (!a) return err('no such loan');
      if (a.status === 'redeemed' || a.status === 'settled') return err('loan already closed');
      if (by !== a.borrower) return err('only the borrower may redeem');
      const bk = await ownerKeyOf(a.borrower); // the CURRENT owner key — post-recovery, this is the new key
      if (!bk) return err('borrower account has no current owner');
      if (!(await sigOk(bk, loanId, a.seq, 'redeem', {}, sig))) return err('bad signature');
      a.status = 'redeemed'; a.seq++;
      for (const p of a.collateral) if (liens.get(p) === loanId) liens.delete(p);
      await save(loanId, a);
      return ok(a);
    },

    /**
     * Transfer the CLAIM (the lender's position — the right to this loan's income + the redirect target) to a
     * new holder. THIS is what makes the position TRADABLE (ADR 0021/0022): redirectFor returns the loan's
     * `lenderAddress`, so updating it here makes the income-redirect FOLLOW THE HOLDER automatically. Authorized
     * by the CURRENT holder's signature (over the loan's current seq). Borrower, collateral + terms are
     * untouched — only WHO receives the income changes. The price/value side is the offer-safe buy at the
     * payment layer; this records the holder change. A claim on a closed loan can't be transferred.
     */
    async transferClaim({ loanId, to, toAddress, sig, price, mandate, now = 0 }) {
      const a = get(loanId); if (!a) return err('no such loan');
      if (a.status === 'redeemed' || a.status === 'settled') return err('loan already closed');
      const hk = await ownerKeyOf(a.lender); // the CURRENT holder authorizes the transfer
      if (!hk) return err('claim holder has no current owner key');
      if (mandate) {
        // STANDING MANDATE (ADR 0028): the patron issued the Aegis a `trade` cap over an enumerated claim-set
        // (each with a floor) under a total cap + expiry. The patron must currently HOLD this claim; the Aegis
        // (leaf holder) must itself sign THIS transfer (holding the cap is not enough); and the cumulative spend,
        // keyed by the patron + the leaf's SIGNED nonce so it can't be reset, must stay under the cap. The chain
        // is verified against the SAME canonical bytes cap-model signs (our `canon` == its `stable`).
        const patronPub = Array.isArray(mandate) && mandate[0] && mandate[0].claims ? mandate[0].claims.iss : null;
        if (!patronPub) return err('malformed mandate');
        if ((await ownerKeyOf(a.lender)) !== patronPub) return err('mandate patron does not hold this claim');
        const mr = await verifyMandate(mandate, { patronPub, claimId: loanId, price: Number(price), now });
        if (!mr.ok) return err(`mandate: ${mr.reason}`);
        if (!(await sigOk(mr.aegisPub, loanId, a.seq, 'transferClaim', { to, toAddress }, sig))) return err('bad aegis signature');
        const key = mandateKey(patronPub, mr.leaf);
        const m = mandates.get(key) ?? { spent: 0, revoked: false };
        if (m.revoked) return err('mandate revoked');
        if (m.spent + Number(price) > mr.terms.totalCap) return err('mandate total cap exceeded');
        m.spent += Number(price); mandates.set(key, m);
      } else {
        // DIRECT transfer — the CURRENT holder signs it themselves (first-sale off moimoi, where the worker holds
        // moimoi's key). Standing delegated authority is the `mandate` path above (ADR 0028); the per-loan,
        // single-use delegate-key (ADR 0026 L1b) was superseded by it and removed.
        if (!(await sigOk(hk, loanId, a.seq, 'transferClaim', { to, toAddress }, sig))) return err('bad signature');
      }
      const tk = await ownerKeyOf(to); if (!tk) return err('new holder must be a registered account');
      a.lender = to; a.lenderAddress = toAddress ?? a.lenderAddress; a.seq++;
      await save(loanId, a);
      return ok(a);
    },

    /**
     * Mark a past-due loan defaulted. Anyone may trigger once the term has elapsed. Note what default does
     * NOT do: it does not move ownership, it does not lift the liens, it does not touch the borrower beyond
     * the already-pledged collateral. It only flips status so the income now counts toward recovery (below).
     * There is deliberately no "seize" path — financial remedy only (ADR 0011 §4).
     */
    async markDefault({ loanId, now }) {
      const a = get(loanId); if (!a) return err('no such loan');
      if (a.status !== 'active') return err(`cannot default a ${a.status} loan`);
      if (now < a.dueAt) return err('term has not elapsed');
      a.status = 'defaulted'; a.seq++;
      await save(loanId, a);
      return ok(a);
    },

    /**
     * The payment layer reports income the lender has received from the collateral. Pre-default this is the
     * lender's yield (their interest — antichresis "fruits"); post-default it is applied toward recovering
     * the principal. Once the lender is made whole, the loan self-settles and the liens lift — the collateral
     * returns to the borrower with NO seizure, NO pursuit, the debt extinguished by the asset's own income.
     * (On-chain this is called by the loan contract / payout hook, not by a user.)
     */
    async creditIncome({ loanId, amount }) {
      const a = get(loanId); if (!a) return err('no such loan');
      if (a.status === 'redeemed' || a.status === 'settled') return err('loan already closed');
      if (!(amount > 0)) return err('amount must be positive');
      if (a.status === 'defaulted') {
        a.recovered += amount;
        if (a.recovered >= owed(a)) { // made whole from the income stream alone
          a.status = 'settled'; a.seq++;
          for (const p of a.collateral) if (liens.get(p) === loanId) liens.delete(p);
        }
        await save(loanId, a);
      }
      // pre-default income is the lender's interest; it does not amortize principal (pure antichresis).
      return ok(a);
    },

    /** Read a loan's published state. */
    getLoan({ loanId }) { const a = get(loanId); return a ? view(a) : null; },
    /** Which loan a post is pledged to (the lien projection the ownership registry must consult before it
     *  permits a transfer/rotate of that post — a lien binds the asset, and must survive key recovery). */
    getLien({ postId }) { return liens.get(postId) ?? null; },

    /** CONTRACT-SIDE REDIRECT (ADR 0013/0014 private-lien): where should this post's owner-cut go? Returns the
     *  lender's payout address iff the post is under a LIVE lien (active/defaulted — the lien Map only holds
     *  those; redeem/settle delete it), else null. The royalty/payout contract calls this IN-VAT at buy time —
     *  so a liened post's income reaches the lender (the usufruct) WITHOUT any public lien to leak. */
    redirectFor({ postId }) {
      const loanId = liens.get(postId);
      if (!loanId) return null;
      return get(loanId)?.lenderAddress ?? null;
    },
    // IN-VAT ONLY (ADR 0025): who holds the claim NOW, by loanId — used by the redeem swap to settle the
    // repayment to the CURRENT holder. NOT on the public view (the borrower must never see the holder).
    lenderAddressOf({ loanId }) { return get(loanId)?.lenderAddress ?? null; },

    // ADR 0028: the patron revokes a standing mandate — signs over its SIGNED nonce; further ops under it are
    // refused (the inviolable exit at the mandate level). Creates the accounting entry if none exists yet.
    async revokeMandate({ patronPub, nonce, sig }) {
      if (!patronPub || !nonce) return err('patronPub + nonce required');
      if (!(await verify(patronPub, te.encode(canon({ op: 'revokeMandate', nonce })), sig))) return err('bad revoke signature');
      const key = `${patronPub}:${nonce}`;
      const m = mandates.get(key) ?? { spent: 0, revoked: false };
      m.revoked = true; mandates.set(key, m);
      return { ok: true, revoked: key };
    },
  };
};
