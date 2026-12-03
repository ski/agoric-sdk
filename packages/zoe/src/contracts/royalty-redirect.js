// @ts-check
/**
 * Contract-side redirect (ADR 0013/0014 private-lien): when a post is under a live lien, its OWNER's cut is
 * routed to the lender (`redirectTo`); ancestors + the protocol cut are untouched. PURE (no Zoe deps) so it's
 * unit-testable in plain Node and reusable in-vat. The royalty contract resolves the lien IN-VAT
 * (`E(lending).redirectFor({postId})`) and then calls this — so a liened post's income reaches the lender (the
 * usufruct) with NO public lien to leak who/what.
 *
 * @param {{address:string,value:bigint}[]} recipients
 * @param {string|undefined} ownerAddress  which recipient is the post owner (the redirectable cut)
 * @param {string|null} redirectTo  the lender's payout address, or null if the post isn't liened
 */
export const redirectRecipients = (recipients, ownerAddress, redirectTo) =>
  redirectTo && ownerAddress
    ? recipients.map((r) => (r.address === ownerAddress ? { address: redirectTo, value: r.value } : r))
    : recipients;
