// @ts-check
/**
 * amm-pool-core — the PERMISSIONLESS multi-pool orchestration layer for ADR 0106. PURE logic, no Zoe: pool
 * creation, deposit/withdraw quoting, and swaps, keyed by an arbitrary `poolId`. The Zoe contract (amm-pool.js)
 * wires real ERTP assets + escrow + a per-pool LP mint to this; a Node test can drive it directly — the same
 * pure-core/contract split feed-market-core.js and the ownership registry (spike e) use.
 *
 * Corrected 2026-09-14 (before the Zoe wrapper was written): an earlier version of this module tracked LP
 * shares in an internal `lpBalances` Map, keyed by holder — the exact non-portable-ledger shape ADR 0106
 * rejected for the traded assets, and inconsistent with this module's own claim that LP shares are real,
 * portable tokens. Fixed: LP shares are a genuine Zoe-minted ERTP asset (`zcf.makeZCFMint` per pool, in the
 * Zoe wrapper) — Zoe's own mint and seats track who holds how many, so this pure core only needs the pool's
 * AGGREGATE state (reserveA, reserveB, supplyLP), never a per-holder ledger. `deposit` computes how much LP to
 * mint; `withdraw` computes proceeds for however much LP was actually burned. The Zoe wrapper is the only place
 * "did the caller actually own that LP amount" is enforced — by Zoe's escrow, not by anything in this module.
 *
 * Injected:
 *   publish(poolId, stateView) -> void   (vstorage projection; best-effort, like feed-market-core's `publish`)
 *   store  { get(id)->rec|undefined, set(id,rec) }   (defaults to a Map)
 */
import { depositQuote, withdrawQuote, swapExactIn, spotPrice } from './amm-math.js';

export const makeAmmFactory = ({ publish, store } = {}) => {
  const S = store || (() => { const m = new Map(); return { get: (k) => m.get(k), set: (k, v) => m.set(k, v) }; })();
  const pub = publish || (() => {});

  const get = (id) => { const r = S.get(id); if (!r) throw Error(`pool ${id} does not exist`); return r; };

  const view = (id, r) => harden({
    poolId: id, brandA: r.brandA, brandB: r.brandB, feeBp: String(r.feeBp),
    reserveA: String(r.reserveA), reserveB: String(r.reserveB), supplyLP: String(r.supplyLP),
    spotAperB: String(spotPrice(r.reserveB, r.reserveA)), spotBperA: String(spotPrice(r.reserveA, r.reserveB)),
    opSeq: String(r.opSeq),
  });
  const project = (id) => { try { pub(id, view(id, get(id))); } catch { /* best-effort */ } };

  return harden({
    /** OPEN a pool for a (brandA, brandB) pair — permissionless, ANYONE may call this, no gate, no protocol
     *  approval. Refused only if `poolId` is already taken (the caller picks the id; a real deployment would
     *  derive it deterministically from the two brands so duplicate pools for the same pair are self-evident,
     *  not enforced here since brand identity comparison is a Zoe-layer concern this pure core doesn't have). */
    openPool: ({ poolId, brandA, brandB, feeBp }) => {
      if (!poolId) throw Error('poolId required');
      if (!brandA || !brandB) throw Error('brandA and brandB required');
      if (S.get(poolId)) throw Error(`pool ${poolId} already exists`);
      const fee = feeBp == null ? 30n : BigInt(feeBp);
      if (fee < 0n || fee >= 10000n) throw Error('feeBp must be in [0, 10000)');
      const r = { poolId, brandA, brandB, feeBp: fee, reserveA: 0n, reserveB: 0n, supplyLP: 0n, opSeq: 0n };
      S.set(poolId, r);
      project(poolId);
      return harden({ ok: true, poolId, brandA, brandB, feeBp: String(fee) });
    },

    /** DEPOSIT liquidity — escrowing `amountA` and `amountB` in the real Zoe offer is the authority; the Zoe
     *  wrapper mints exactly `minted` (+ `lockedForever` on the very first deposit, held by the contract, never
     *  by any holder) real LP tokens in response to what this returns. The first deposit sets the pool's price;
     *  the caller/Zoe-wrapper is responsible for refusing/refunding a badly-ratioed later deposit before it
     *  reaches here, same division of responsibility as feed-market-core's cost/split calls. */
    deposit: ({ poolId, amountA, amountB }) => {
      const r = get(poolId);
      const a = BigInt(amountA); const b = BigInt(amountB);
      const { minted, lockedForever } = depositQuote(r.reserveA, r.reserveB, r.supplyLP, a, b);
      r.reserveA += a; r.reserveB += b; r.supplyLP += minted + lockedForever;
      project(poolId);
      return harden({ ok: true, poolId, minted: String(minted), lockedForever: String(lockedForever), reserveA: String(r.reserveA), reserveB: String(r.reserveB), supplyLP: String(r.supplyLP) });
    },

    /** WITHDRAW liquidity — burning `lpBurn` real LP tokens (in the real Zoe offer, via the pool's own ZCFMint)
     *  is the authority; Zoe's mint refuses to burn more than the caller's seat actually escrowed, so this
     *  module never needs to know WHO is withdrawing, only how much LP was actually destroyed. Pro-rata
     *  proceeds from amm-math's withdrawQuote; never more than the pool actually holds. */
    withdraw: ({ poolId, lpBurn }) => {
      const r = get(poolId);
      const n = BigInt(lpBurn);
      const { amountA, amountB } = withdrawQuote(r.reserveA, r.reserveB, r.supplyLP, n);
      r.reserveA -= amountA; r.reserveB -= amountB; r.supplyLP -= n;
      r.opSeq += 1n;
      project(poolId);
      return harden({ ok: true, poolId, burned: String(n), amountA: String(amountA), amountB: String(amountB), reserveA: String(r.reserveA), reserveB: String(r.reserveB), supplyLP: String(r.supplyLP) });
    },

    /** SWAP — giving `amountIn` of the `sideIn` asset (in the real offer) is the authority; returns how much
     *  of the other asset comes back after the pool's own fee (accrues to LPs via the growing reserve). */
    swap: ({ poolId, sideIn, amountIn }) => {
      const r = get(poolId);
      if (sideIn !== 'A' && sideIn !== 'B') throw Error("sideIn must be 'A' or 'B'");
      const n = BigInt(amountIn);
      const [reserveIn, reserveOut] = sideIn === 'A' ? [r.reserveA, r.reserveB] : [r.reserveB, r.reserveA];
      const amountOut = swapExactIn(reserveIn, reserveOut, n, r.feeBp);
      if (sideIn === 'A') { r.reserveA += n; r.reserveB -= amountOut; }
      else { r.reserveB += n; r.reserveA -= amountOut; }
      r.opSeq += 1n;
      project(poolId);
      return harden({ ok: true, poolId, sideIn, amountIn: String(n), amountOut: String(amountOut), reserveA: String(r.reserveA), reserveB: String(r.reserveB) });
    },

    quoteSwap: (id, sideIn, amountIn) => {
      const r = get(id);
      const [reserveIn, reserveOut] = sideIn === 'A' ? [r.reserveA, r.reserveB] : [r.reserveB, r.reserveA];
      return String(swapExactIn(reserveIn, reserveOut, BigInt(amountIn), r.feeBp));
    },
    exists: (id) => !!S.get(id),
    getState: (id) => view(id, get(id)),
  });
};
harden(makeAmmFactory);
