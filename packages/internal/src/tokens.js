// @ts-check

/** @typedef {'MOI' | 'BLD'} TokenKeyword */

/**
 * This is defined by ERTP. For dependency pragmatism it's repeated here. We
 * rely on the static type check and unit tests to detect any incompatibility.
 */
const NAT = 'nat';

// ADR 0165 (moimoi fork): full denom unification -- one coin for stake,
// gas, and spend, registered once in the bank as MOI/umoi. Stake.symbol
// stays the distinct string 'BLD' -- some upstream proposals
// (orchestration/start-stakeBld.js, vats/upgrade-provisionPool-to-BLD-
// proposal.js) key a promise-space lookup on it dynamically
// (consume: { [Stake.symbol]: ... }), and basic-behaviors.js's
// addBankAssets resolves that 'BLD' slot to the SAME MOI issuer/brand --
// so those consumers transparently get the one real asset, not a second
// live denom. Only Stable is ever bank-registered.
export const Stable = harden(
  /** @type {const} */ ({
    symbol: 'MOI',
    denom: 'umoi',
    proposedName: 'moimoi token',
    assetKind: NAT,
    displayInfo: {
      decimalPlaces: 6,
      assetKind: NAT,
    },
  }),
);

export const Stake = harden(
  /** @type {const} */ ({
    symbol: 'BLD',
    denom: 'umoi',
    proposedName: 'moimoi token',
    assetKind: NAT,
    displayInfo: {
      decimalPlaces: 6,
      assetKind: NAT,
    },
  }),
);
