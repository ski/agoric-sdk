// @ts-check
/**
 * loan-payments — the MONEY lifecycle of a usufruct loan (ADR 0011), composed over the registries.
 *
 * The registries (loan + post + ownership) hold the lien + lifecycle of record; this module is the thin
 * orchestration that moves IST at the four money moments, and — the heart of antichresis — REDIRECTS a
 * liened post's income to the lender. It expresses ADR 0011's "the Zoe loan contract rebinds the payout"
 * not as a stateful escrow but declaratively: the LIEN is the standing authority, and the income path simply
 * reads it. Nothing here can reach a person — it only moves the fruits of pledged property.
 *
 * Money primitive is INJECTED (`pay`), so the same orchestration runs over a mock ledger here and over the
 * relay's on-chain `/pay` + the royalty-market split in production:
 *   pay({ from, to, amount, memo }) -> Promise<void>      ('market' is the external income source/buyer)
 *
 * The four moments:
 *   - originate : record the lien (loans.originate), then move `principal` lender → borrower.
 *   - onIncome  : a license/royalty on a post. If the post is LIENED, the income flows to the LENDER (the
 *                 usufruct) and is recorded against the loan (post-default it counts toward made-whole, then
 *                 the loan self-settles and the lien lifts); otherwise it flows to the post's owner.
 *   - redeem    : borrower repays `owed` → lender; the registry lifts the lien (the inviolable exit).
 *
 * (On-chain, originate/redeem are one atomic Zoe offer each — repayment and lien-lift settle together. Here
 * they are sequenced; the registry's signature checks are deterministic, so there is no mid-step failure to
 * unwind in the model.)
 */

export const makeLoanPayments = ({ loans, posts, pay }) => ({
  async originate(args) {
    const r = await loans.originate(args);
    if (!r.ok) return r;
    await pay({ from: args.lender, to: args.borrower, amount: args.principal, memo: `loan ${args.loanId} principal` });
    return r;
  },

  /** Route a unit of income from a post. Liened → the lender (recorded against the loan); else → the owner. */
  async onIncome({ postId, amount }) {
    const loanId = loans.getLien({ postId });
    if (!loanId) {
      const owner = posts.postOwner({ postId });
      await pay({ from: 'market', to: owner, amount, memo: `income ${postId} → owner` });
      return { to: owner, viaLoan: null };
    }
    const loan = loans.getLoan({ loanId });
    await pay({ from: 'market', to: loan.lender, amount, memo: `income ${postId} → lender (usufruct)` });
    await loans.creditIncome({ loanId, amount }); // post-default this accrues toward made-whole → self-settle
    return { to: loan.lender, viaLoan: loanId };
  },

  async redeem(args) {
    const loan = loans.getLoan({ loanId: args.loanId });
    if (!loan) return { ok: false, reason: 'no such loan' };
    const r = await loans.redeem(args); // signature-gated; only lifts the lien if authorized
    if (!r.ok) return r;
    await pay({ from: loan.borrower, to: loan.lender, amount: loan.owed, memo: `loan ${args.loanId} redeem` });
    return r;
  },
});
