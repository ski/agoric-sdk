// @ts-check
/**
 * The LENDING registry as a single Agoric contract (ADR 0011/0012) — loan + post ownership in one vat.
 *
 * The loan logic and the post-ownership logic reference each other (loan `eligible` ← post `ownsAll`; post
 * `lienOf` ← loan `getLien`). Deploying them as two separate Zoe instances would create a bootstrap cycle
 * (each needs the other's instance at start). Hosting both proven logic modules in ONE vat resolves it: the
 * cross-references are ordinary in-vat closures, wired here, no cross-vat refs, one deploy, one instance.
 *
 * Sources its capabilities from the chain (mirrors ownership-registry-contract):
 *   - verify   ← bundled tweetnacl (XS/SES; passkey signs WebCrypto, contract verifies tweetnacl). `verifier` overrides.
 *   - now      ← chain timer (loan dueAt / default).
 *   - publish  ← chainStorage: `<root>/loans/<loanId>` and `<root>/posts/<postId>` (the public projections).
 *   - ownerKeyOf ← the account ownership registry instance (so liens bind the ACCOUNT and survive key recovery).
 *
 * No Zoe issuers — authority is signatures. Principal + income redirect live at the payment layer (the
 * worker's relay /pay + lien-aware royalty routing), which calls creditIncome as income flows.
 *
 * privateArgs: { timerService, storageNode, ownership?: { getState }, verifier? }
 */
import { Far, E } from '@endo/far';
import { AmountMath } from '@agoric/ertp';
import { M } from '@agoric/store';
import { atomicRearrange, withdrawFromSeat } from '../../contractSupport/index.js';
import nacl from './tweetnacl.js';
import { makeLoanRegistry } from './loan-registry.js';
import { makePostRegistry } from './post-registry.js';

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64LUT = (() => { const m = {}; for (let i = 0; i < B64.length; i++) m[B64[i]] = i; return m; })();
const b64uToBytes = (s) => {
  let bits = 0, val = 0; const out = [];
  for (const ch of String(s)) { const d = B64LUT[ch]; if (d === undefined) continue; val = (val << 6) | d; bits += 6; if (bits >= 8) { bits -= 8; out.push((val >> bits) & 0xff); } }
  return new Uint8Array(out);
};

export const start = async (zcf, privateArgs) => {
  const { verifier, ownership, timerService, storageNode, namesByAddress, lenderPayoutAddress, monetaryPolicy } = privateArgs;
  const verify = verifier
    ? (pub, msg, sig) => E(verifier).verify(pub, msg, sig)
    : (pub, msg, sig) => { try { return nacl.sign.detached.verify(msg, b64uToBytes(sig), b64uToBytes(pub)); } catch { return false; } };
  const ownerKeyOf = ownership
    ? async (id) => { const s = await E(ownership).getState({ accountId: id }); return s ? s.owner : null; }
    : (id) => id;
  const nowMs = async () => { const t = await E(timerService).getCurrentTimestamp(); return Number(t && typeof t === 'object' ? t.absValue : t); };

  const safe = (id) => String(id).replace(/[^a-zA-Z0-9_-]/g, '_');
  const loansNode = await E(storageNode).makeChildNode('loans');
  const postsNode = await E(storageNode).makeChildNode('posts');
  const publishLoan = async (id, v) => { const c = await E(loansNode).makeChildNode(safe(id)); await E(c).setValue(JSON.stringify(v)); };
  const publishPost = async (id, v) => { const c = await E(postsNode).makeChildNode(safe(id)); await E(c).setValue(JSON.stringify(v)); };

  // wire the two registries to EACH OTHER (the cycle, resolved in-vat — the closures run at request time,
  // by which point both bindings are assigned).
  /** @type {ReturnType<typeof makeLoanRegistry>} */ let loans;
  const posts = makePostRegistry({ verify, publish: publishPost, ownerKeyOf, lienOf: (postId) => loans.getLien({ postId }) });
  loans = makeLoanRegistry({ verify, publish: publishLoan, ownerKeyOf, eligible: async (b, c) => posts.ownsAll(b, c) });

  // ── VALUE LAYER (ADR 0018): the lender POOL + offer-safe originate/redeem. ───────────────────────────────
  // Conditional on an IST issuer bound at deploy (issuerKeywordRecord `{ Pool: <IST> }`). WITHOUT it the
  // contract stays signatures-only (back-compat — existing deploy keeps working). WITH it, principal moves
  // OFFER-SAFELY *inside Zoe* — retiring the hand-rolled relay `/pay` two-step that could record a lien with no
  // principal (or vice-versa). The pool is the source of principal + the sink for repayments + redirected
  // income. "Income, not the object" (ADR 0011); the swap shape mirrors royalty-market's proven `atomicRearrange`.
  const istBrand = zcf.getTerms().brands?.Pool;
  let valueFacet = {};
  if (istBrand) {
    const istIssuer = zcf.getTerms().issuers.Pool;
    // same issuer under extra keywords so borrow/redeem proposals read cleanly (Principal / Repayment).
    await zcf.saveIssuer(istIssuer, 'Principal');
    await zcf.saveIssuer(istIssuer, 'Repayment');
    await zcf.saveIssuer(istIssuer, 'Price'); // the claim-buy's purchase price (ADR 0021/0022)
    const depositFacetFor = (addr) => E(namesByAddress).lookup(addr, 'depositFacet');
    const { zcfSeat: pool } = zcf.makeEmptySeatKit();
    const ist = (v) => AmountMath.make(istBrand, BigInt(v));
    const poolAlloc = () => pool.getAmountAllocated('Pool', istBrand);
    const poolBalance = () => Number(poolAlloc().value);

    valueFacet = {
      // PLATFORM seeds/tops-up the pool: give `{ Pool }` → into the pool seat.
      makeFundInvitation: () => zcf.makeInvitation(async (seat) => {
        try {
          atomicRearrange(zcf, harden([[seat, pool, { Pool: seat.getAmountAllocated('Pool', istBrand) }]]));
          seat.exit();
          return harden({ ok: true, pool: poolBalance() });
        } catch (err) { if (!seat.hasExited()) seat.exit(); return harden({ ok: false, reason: `fund error: ${err && err.message ? err.message : String(err)}` }); }
      }, 'moimoi-fund-pool', undefined, M.splitRecord({ give: { Pool: M.any() } })),

      // BORROW (originate): want `{ Principal }`. Record the lien AND pay principal from the pool — atomically.
      // Pool-sufficiency is checked BEFORE the registry commit; the `atomicRearrange` is synchronous after it —
      // so there is NO state where the lien exists without the principal moving (or vice-versa). Offer-safe.
      makeBorrowInvitation: () => zcf.makeInvitation(async (seat, oa) => {
        try {
          const a = oa && oa.payload ? JSON.parse(oa.payload) : (oa || {});
          const want = ist(a.principal);
          if (!AmountMath.isGTE(poolAlloc(), want)) { seat.exit(); return harden({ ok: false, reason: 'pool insufficient' }); }
          const r = await loans.originate({ ...a, now: await nowMs() });
          if (!r.ok) { seat.exit(); return harden(r); }
          atomicRearrange(zcf, harden([[pool, seat, { Pool: want }, { Principal: want }]]));
          seat.exit();
          return harden({ ...r, principalPaid: a.principal });
        } catch (err) { if (!seat.hasExited()) seat.exit(); return harden({ ok: false, reason: `borrow error: ${err && err.message ? err.message : String(err)}` }); }
      }, 'moimoi-borrow', undefined, M.splitRecord({ want: { Principal: M.any() } })),

      // REDEEM: give `{ Repayment }` (≥ owed). Lift the lien AND sweep the repayment into the pool — atomically.
      // If the registry rejects, the seat exits with the Repayment intact (Zoe refund) — no half-redeem.
      makeRedeemInvitation: () => zcf.makeInvitation(async (seat, oa) => {
        try {
          const a = oa && oa.payload ? JSON.parse(oa.payload) : (oa || {});
          const paid = seat.getAmountAllocated('Repayment', istBrand);
          const lv = loans.getLoan({ loanId: a.loanId });
          const owed = lv && (lv.owed != null ? lv.owed : (lv.loan && lv.loan.owed));
          if (owed != null && !AmountMath.isGTE(paid, ist(owed))) { seat.exit(); return harden({ ok: false, reason: 'repayment below owed' }); }
          // SETTLE TO THE CURRENT HOLDER (ADR 0025) — read who holds it BEFORE redeem closes the loan. If the
          // claim was SOLD (lenderAddress ≠ the lender of first resort's payout), the repayment makes that holder
          // whole — the pool already exited when it sold the claim. Else (pool still holds it) replenish the pool.
          const holderAddr = loans.lenderAddressOf({ loanId: a.loanId });
          const r = await loans.redeem({ ...a, now: await nowMs() });
          if (!r.ok) { seat.exit(); return harden(r); }
          if (holderAddr && lenderPayoutAddress && holderAddr !== lenderPayoutAddress) {
            const { zcfSeat: proceeds } = zcf.makeEmptySeatKit();
            atomicRearrange(zcf, harden([[seat, proceeds, { Repayment: paid }]]));
            seat.exit();
            const pmt = await withdrawFromSeat(zcf, proceeds, harden({ Repayment: paid }));
            await E(depositFacetFor(holderAddr)).receive(pmt.Repayment);
            proceeds.exit();
          } else {
            atomicRearrange(zcf, harden([[seat, pool, { Repayment: paid }, { Pool: paid }]]));
            seat.exit();
          }
          return harden(r);
        } catch (err) { if (!seat.hasExited()) seat.exit(); return harden({ ok: false, reason: `redeem error: ${err && err.message ? err.message : String(err)}` }); }
      }, 'moimoi-redeem', undefined, M.splitRecord({ give: { Repayment: M.any() } })),

      // CLAIM BUY (ADR 0021/0022 — the feed IS the market): buy a loan's CLAIM (the lender's position) for
      // `Price`. Offer-safe: give `{ Price }`; the SELLER's transferClaim signature (in offerArgs.payload)
      // authorizes the holder change. transferClaim runs FIRST — if the registry rejects it, the buyer's Price
      // is refunded (no pay-without-transfer); only then is the Price swept to the SELLER's address. The income
      // redirect then follows the new holder automatically (redirectFor reads lenderAddress). The claim is a
      // registry field, not an ERTP asset, so the caller confirms via the projection, not numWantsSatisfied.
      makeClaimBuyInvitation: () => zcf.makeInvitation(async (seat, oa) => {
        try {
          const a = oa && oa.payload ? JSON.parse(oa.payload) : (oa || {});
          const r = await loans.transferClaim({ loanId: a.loanId, to: a.to, toAddress: a.toAddress, sig: a.sig, mandate: a.mandate, price: a.price, now: await nowMs() }); // mandate → standing trade mandate (ADR 0028)
          if (!r.ok) { seat.exit(); return harden(r); } // refund the buyer's Price — no claim, no payment
          const price = ist(a.price);
          if (a.sellerAddress && a.sellerAddress === lenderPayoutAddress) {
            // FIRST SALE off the lender of first resort — the price REPLENISHES the pool (ADR 0025 entry side),
            // so the lent capital is recovered before the redeem later settles the buyer. Pool stays solvent.
            atomicRearrange(zcf, harden([[seat, pool, { Price: price }, { Pool: price }]]));
            seat.exit();
          } else {
            // RESALE — the SELLING holder is paid directly (peer-to-peer secondary sale), minus optional monetaryPolicy burn.
            const { zcfSeat: proceeds } = zcf.makeEmptySeatKit();
            atomicRearrange(zcf, harden([[seat, proceeds, { Price: price }]]));
            seat.exit();
            const gross = BigInt(a.price);
            let net = gross;
            if (monetaryPolicy) {
              const minBurn = BigInt(await E(monetaryPolicy).requiredBurn(gross));
              if (minBurn > 0n && minBurn < gross) {
                const burnPmt = await withdrawFromSeat(zcf, proceeds, harden({ Price: ist(minBurn) }));
                await E(monetaryPolicy).burnPayment(burnPmt.Price);
                net = gross - minBurn;
              }
            }
            if (net > 0n) {
              const pmt = await withdrawFromSeat(zcf, proceeds, harden({ Price: ist(net) }));
              await E(depositFacetFor(a.sellerAddress)).receive(pmt.Price);
            }
            proceeds.exit();
          }
          return harden({ ...r, paid: a.price, seller: a.sellerAddress });
        } catch (err) { if (!seat.hasExited()) seat.exit(); return harden({ ok: false, reason: `claim-buy error: ${err && err.message ? err.message : String(err)}` }); }
      }, 'moimoi-claim-buy', undefined, M.splitRecord({ give: { Price: M.any() } })),

      // FILL OFFER (ADR 0029): a lender accepts a borrower's lender-agnostic offer. The lender gives `{ Principal }`;
      // originateFromOffer records the lien (borrower = offer.borrower, lender = the accepter) — first-accept-wins
      // via no-double-pledge — then routes the Principal to the OFFLINE borrower's deposit facet. The lender now
      // holds the claim (income redirects to them). Mirrors borrow's atomicity + redeem's deposit-to-address payout.
      makeFillOfferInvitation: () => zcf.makeInvitation(async (seat, oa) => {
        try {
          const a = oa && oa.payload ? JSON.parse(oa.payload) : (oa || {});
          // `borrowMandate` (ADR 0029 P4): present when the borrower's AEGIS signed the offer under a bounded
          // borrow mandate (she was offline). originateFromOffer verifies it's rooted in her + within bounds.
          const { offer, accept, borrowerAddress, lenderAddress, borrowMandate = null } = a;
          const principal = seat.getAmountAllocated('Principal', istBrand);
          const r = await loans.originateFromOffer({ offer, accept, now: await nowMs(), lenderAddress, borrowMandate });
          if (!r.ok) { seat.exit(); return harden(r); } // refund the lender's Principal — no lien, no payment
          const { zcfSeat: proceeds } = zcf.makeEmptySeatKit();
          atomicRearrange(zcf, harden([[seat, proceeds, { Principal: principal }]]));
          seat.exit();
          const pmt = await withdrawFromSeat(zcf, proceeds, harden({ Principal: principal }));
          await E(depositFacetFor(borrowerAddress)).receive(pmt.Principal); // pay the offline borrower
          proceeds.exit();
          return harden(r);
        } catch (err) { if (!seat.hasExited()) seat.exit(); return harden({ ok: false, reason: `fill-offer error: ${err && err.message ? err.message : String(err)}` }); }
      }, 'moimoi-fill-offer', undefined, M.splitRecord({ give: { Principal: M.any() } })),

      // GLASS-WALLED TREASURY (ADR 0019): the pool's solvency is publicly readable — trustless ⇒ verifiable.
      poolBalance,
    };
  }

  const handleLoan = async (op, a) => {
    switch (op) {
      case 'originate': return loans.originate({ ...a, now: await nowMs() });
      case 'redeem': return loans.redeem({ ...a, now: await nowMs() });
      case 'markDefault': return loans.markDefault({ ...a, now: await nowMs() });
      case 'creditIncome': return loans.creditIncome(a);
      case 'transferClaim': return loans.transferClaim({ ...a, now: await nowMs() }); // sell/move the lender's position (ADR 0021/0022); now: mandate expiry (0028)
      case 'revokeMandate': return loans.revokeMandate(a); // ADR 0028: patron pulls a standing trade mandate
      default: return { ok: false, reason: `unknown loan op ${op}` };
    }
  };
  const handlePost = async (op, a) => {
    switch (op) {
      case 'registerPost': return posts.registerPost(a);
      case 'transferPost': return posts.transferPost(a);
      default: return { ok: false, reason: `unknown post op ${op}` };
    }
  };

  const publicFacet = Far('LendingRegistry', {
    // value layer (ADR 0018) — present only when an IST issuer is bound at deploy (pool + offer-safe swaps).
    ...valueFacet,
    // loan — direct (in-vat callers + the Zoe proof)
    originate: async (a) => loans.originate({ ...a, now: await nowMs() }),
    redeem: async (a) => loans.redeem({ ...a, now: await nowMs() }),
    markDefault: async (a) => loans.markDefault({ ...a, now: await nowMs() }),
    creditIncome: (a) => loans.creditIncome(a),
    transferClaim: async (a) => loans.transferClaim({ ...a, now: await nowMs() }), // ADR 0021/0022: move the lender's position → income follows
    revokeMandate: (a) => loans.revokeMandate(a), // ADR 0028
    getLoan: (a) => loans.getLoan(a),
    getLien: (a) => loans.getLien(a),
    redirectFor: (a) => loans.redirectFor(a), // contract-side redirect: royaltyMarket calls this IN-VAT at buy
    // post — direct
    registerPost: (a) => posts.registerPost(a),
    transferPost: (a) => posts.transferPost(a),
    postOwner: (a) => posts.postOwner(a),
    ownsAll: (account, postIds) => posts.ownsAll(account, postIds),
    // off-chain write paths (smart-wallet executeOffer + a JSON-string payload; sponsored)
    // ROBUSTNESS (chain-wedge fix): the offer RESULT must ALWAYS settle — a throw would leave it pending and
    // freeze the single shared faucet wallet every op funnels through. Catch → a passable {ok:false}.
    makeLoanInvitation: () => zcf.makeInvitation(async (seat, oa) => { seat.exit(); try { const a = oa?.payload ? JSON.parse(oa.payload) : (oa ?? {}); return harden(await handleLoan(a.op, a)); } catch (err) { return harden({ ok: false, reason: `handler error: ${err && err.message ? err.message : String(err)}` }); } }, 'moimoi-loan'),
    makePostInvitation: () => zcf.makeInvitation(async (seat, oa) => { seat.exit(); try { const a = oa?.payload ? JSON.parse(oa.payload) : (oa ?? {}); return harden(await handlePost(a.op, a)); } catch (err) { return harden({ ok: false, reason: `handler error: ${err && err.message ? err.message : String(err)}` }); } }, 'moimoi-post'),
  });

  return harden({ publicFacet });
};
harden(start);
