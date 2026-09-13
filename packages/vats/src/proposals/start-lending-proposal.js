// @ts-check
/**
 * Core-eval proposal: start the COMBINED lending registry (loan + post, ADR 0011/0012) on the live chain,
 * wiring it to consensus — the chain TIMER (loan dueAt/default), chain STORAGE (the public projections under
 * published.moimoiLending.{loans,posts}), and the already-deployed OWNERSHIP registry's public facet (so the
 * loan/post `ownerKeyOf` resolves each account's current owner key — liens bind the account, survive
 * recovery). Verification uses the contract's BUNDLED tweetnacl. Publishes its instance to agoricNames.
 * Paired with build-lending-start.js.
 */
import { E } from '@endo/far';

export const startLendingRegistry = async (permittedPowers, config) => {
  const {
    consume: { agoricNames, agoricNamesAdmin, chainStorage, chainTimerService, namesByAddress, zoe },
    instance: {
      // @ts-expect-error dynamic extension to the promise space
      produce: { lendingRegistry: produceInstance },
    },
  } = permittedPowers;
  void config;

  const installation = await E(agoricNames).lookup('installation', 'lendingRegistry');
  // resolve the deployed ownership registry's public facet for ownerKeyOf (current owner per account)
  const ownershipInstance = await E(agoricNames).lookup('instance', 'ownershipRegistry');
  const ownership = await E(zoe).getPublicFacet(ownershipInstance);
  // the projection root: published.moimoiLending.{loans,posts}.<id>
  const storageNode = await E(chainStorage).makeChildNode('moimoiLending');

  // Bind the chain's IST issuer so the lender POOL + offer-safe originate/redeem activate (ADR 0018). The pool
  // starts EMPTY; the platform funds it afterward via makeFundInvitation (an offer, like any value op). Without
  // this issuer the contract stays signatures-only — so this single line flips lending from ledger to coin.
  const istIssuer = await E(agoricNames).lookup('issuer', 'IST');
  const { instance } = await E(zoe).startInstance(
    installation,
    harden({ Pool: istIssuer }), // the lender pool's IST — value now moves offer-safely INSIDE Zoe
    harden({}),
    // namesByAddress: pay the claim seller/holder (ADR 0021/0022). lenderPayoutAddress: the lender of first
    // resort's wallet (= PROTOCOL_ADDRESS) — the redeem/claim-buy use it to tell a pool-held claim (replenish the
    // pool) from a SOLD one (settle the holder), per ADR 0025.
    harden({ timerService: chainTimerService, storageNode, ownership, namesByAddress, lenderPayoutAddress: 'agoric1275x9n0jhwwqc7nsluh4xrnyq2k6hsjwdzxx5p' }),
  );
  produceInstance.reset();
  produceInstance.resolve(instance);
  await E(E(agoricNamesAdmin).lookupAdmin('instance')).update('lendingRegistry', instance);
  console.log('lendingRegistry started + published to agoricNames.instance (loan + post, one vat)');
};
harden(startLendingRegistry);

export const getManifestForLending = ({ restoreRef }, options) =>
  harden({
    manifest: {
      [startLendingRegistry.name]: {
        consume: { agoricNames: true, agoricNamesAdmin: true, chainStorage: true, chainTimerService: true, namesByAddress: true, zoe: true },
        instance: { produce: { lendingRegistry: true } },
      },
    },
    installations: { lendingRegistry: restoreRef(options.lendingRef) },
    options,
  });
