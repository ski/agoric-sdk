// @ts-check
/**
 * curve-math — the shared bonding-curve + NAV-parity + split arithmetic for ADR 0031 (editions) and ADR 0032
 * (creator shares). "0031 and 0032 share one curve+reserve+NAV module" — this is that module: pure bigint math,
 * no Zoe, no asset kind. Both contracts wire their asset (a SET edition / a NAT share) to the same numbers.
 *
 * All amounts are uist (integer); split ratios are basis points (10000 = 100%).
 */

export const ceilDiv = (a, b) => (a + b - 1n) / b;

/** Speculative price of the n-th unit (0-indexed): a linear bonding curve. */
export const curve = (P0, K, n) => P0 + K * n;

/**
 * The NAV-parity floor (ADR 0032 Invariant 6): minting must never be cheaper than NAV/toReserve, or income
 * pushing NAV above the curve would enable a mint-at-curve → redeem-at-NAV drain. NAV/toReserve =
 * (R/S)/(RBP/10000) = R·10000 / (S·RBP), rounded UP. Zero before any units exist (no NAV yet).
 */
export const parity = (R, S, RBP) => (S === 0n ? 0n : ceilDiv(R * 10000n, S * RBP));

/** effectivePrice(n) = max(curve(n), parity) — the higher of the two floors. */
export const effectivePrice = (P0, K, RBP, R, S) => {
  const c = curve(P0, K, S);
  const f = parity(R, S, RBP);
  return c > f ? c : f;
};

/**
 * Cost (uist) to mint `q` units from state (R, S), summing effectivePrice per unit and PROJECTING the reserve
 * forward as each unit mints (so intra-batch NAV growth is priced too — Invariant 6 holds within a batch).
 */
export const costOf = (R, S, q, { P0, K, RBP }) => {
  let total = 0n, Rp = R, Sp = S;
  for (let i = 0n; i < q; i += 1n) {
    const price = effectivePrice(P0, K, RBP, Rp, Sp);
    total += price;
    Rp += (price * RBP) / 10000n; // the reserve gains the reserve-fraction of this unit's price
    Sp += 1n;
  }
  return total;
};

/**
 * Split a paid-in `cost` into { toReserve, toLineage[], toCreator }. The creator gets the remainder so the
 * split conserves EXACTLY (no dust leaks): toReserve + ΣtoLineage + toCreator === cost.
 */
export const splitOf = (cost, RBP, lineageBps) => {
  const toReserve = (cost * RBP) / 10000n;
  const toLineage = lineageBps.map((bp) => (cost * bp) / 10000n);
  const toCreator = cost - toReserve - toLineage.reduce((s, v) => s + v, 0n);
  return { toReserve, toLineage, toCreator };
};

/** Pro-rata NAV redemption: proceeds for `count` units against reserve R and supply S. Floored ⇒ proceeds ≤ R. */
export const navProceeds = (count, R, S) => (S === 0n ? 0n : (count * R) / S);

harden(curve); harden(parity); harden(effectivePrice); harden(costOf); harden(splitOf); harden(navProceeds); harden(ceilDiv);
