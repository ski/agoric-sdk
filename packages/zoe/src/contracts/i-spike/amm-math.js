// @ts-check
/**
 * amm-math — pure constant-product (x·y=k) AMM arithmetic for ADR 0106's permissionless MOI/X pools. No Zoe,
 * no asset kind: bigint math only, same convention as curve-math.js.
 *
 * Deliberately NOT a generalization of curve-math.js. That module bootstrap-mints a SYNTHETIC ledger asset
 * against one real reserve (right for a creator's brand-new share token, ADR 0031/0032). This module is for
 * TWO real, pre-existing, portable assets trading symmetrically — LP shares are a real fungible claim on the
 * pool's reserves, not a per-contract ledger entry (see ADR 0106 §3.1 for why the two don't generalize).
 */

/** Integer square root (bigint), used for the initial LP mint — no bigint Math.sqrt exists. */
export const isqrt = (n) => {
  if (n < 0n) throw Error('isqrt of a negative number');
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) { x = y; y = (x + n / x) / 2n; }
  return x;
};

/** Locked forever on the FIRST deposit (Uniswap V2's own floor) — makes draining a fresh pool down to zero
 *  reserves (and thus a division-by-zero / free-mint griefing path) impossible; the cost is borne once. */
export const MINIMUM_LIQUIDITY = 1000n;

/**
 * LP shares minted for a deposit of (amountA, amountB) into a pool currently holding (reserveA, reserveB,
 * supplyLP). The FIRST deposit sets the pool's price and mints sqrt(amountA·amountB) minus the permanently
 * locked floor; every later deposit must match the CURRENT ratio or forfeit value on the imbalanced side — this
 * module only quotes, the caller/contract is responsible for enforcing the two-sided ratio (or refunding the
 * excess) before calling it.
 */
export const depositQuote = (reserveA, reserveB, supplyLP, amountA, amountB) => {
  if (amountA <= 0n || amountB <= 0n) throw Error('both amounts must be > 0');
  if (supplyLP === 0n) {
    const minted = isqrt(amountA * amountB);
    if (minted <= MINIMUM_LIQUIDITY) throw Error('initial deposit too small to exceed MINIMUM_LIQUIDITY');
    return { minted: minted - MINIMUM_LIQUIDITY, lockedForever: MINIMUM_LIQUIDITY };
  }
  if (reserveA <= 0n || reserveB <= 0n) throw Error('pool has supply but no reserves — inconsistent state');
  const byA = (amountA * supplyLP) / reserveA;
  const byB = (amountB * supplyLP) / reserveB;
  const minted = byA < byB ? byA : byB;
  if (minted <= 0n) throw Error('deposit too small to mint any LP shares at the current ratio');
  return { minted, lockedForever: 0n };
};

/** Pro-rata withdrawal: burn `lpBurn` of `supplyLP` for a proportional slice of both reserves. Floored, so
 *  proceeds never exceed the pool's actual holdings — solvent by construction, same invariant as curve-math's
 *  navProceeds. */
export const withdrawQuote = (reserveA, reserveB, supplyLP, lpBurn) => {
  if (lpBurn <= 0n) throw Error('lpBurn > 0 required');
  if (supplyLP <= 0n) throw Error('pool has no supply to withdraw against');
  if (lpBurn > supplyLP) throw Error('cannot burn more LP than the total supply');
  const amountA = (lpBurn * reserveA) / supplyLP;
  const amountB = (lpBurn * reserveB) / supplyLP;
  return { amountA, amountB };
};

/**
 * Swap: given `amountIn` of the IN asset, how much of the OUT asset comes back, after a `feeBp` cut that stays
 * IN THE POOL (grows the reserve, accrues to LP holders pro-rata on withdrawal — never paid out separately).
 * Standard constant-product invariant: (reserveIn + amountInAfterFee)·(reserveOut − amountOut) = reserveIn·reserveOut.
 * Default fee 30 bps (0.3%) — the conventional AMM default; callers may override per pool.
 */
export const swapExactIn = (reserveIn, reserveOut, amountIn, feeBp = 30n) => {
  if (amountIn <= 0n) throw Error('amountIn > 0 required');
  if (reserveIn <= 0n || reserveOut <= 0n) throw Error('pool has no liquidity');
  if (feeBp < 0n || feeBp >= 10000n) throw Error('feeBp must be in [0, 10000)');
  const amountInAfterFee = amountIn * (10000n - feeBp);
  const numerator = amountInAfterFee * reserveOut;
  const denominator = reserveIn * 10000n + amountInAfterFee;
  const amountOut = numerator / denominator;
  if (amountOut <= 0n) throw Error('amountIn too small to yield any output at this price');
  if (amountOut >= reserveOut) throw Error('insufficient liquidity in the pool for this trade size');
  return amountOut;
};

/** Current spot price (display only — ignores fee and slippage): micro-units of OUT per 1 whole unit of IN. */
export const spotPrice = (reserveIn, reserveOut) => (reserveIn <= 0n ? 0n : (reserveOut * 1_000_000n) / reserveIn);

harden(isqrt); harden(depositQuote); harden(withdrawQuote); harden(swapExactIn); harden(spotPrice);
