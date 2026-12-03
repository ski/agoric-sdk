// @ts-check
/**
 * Core-eval proposal: start the ownership-registry contract on the live chain, wiring it to consensus —
 * the chain TIMER (for timelocks) and chain STORAGE (the public projection) — and publish its instance to
 * agoricNames. Verification uses the contract's BUNDLED tweetnacl (no privateArgs verifier). To prove it
 * live, optionally register a demo account (its signature was produced off-chain by a passkey-style key and
 * is checked on-chain by tweetnacl) so chain storage gets populated. Paired with build-ownership-start.js.
 */
import { E } from '@endo/far';

export const startOwnershipRegistry = async (permittedPowers, config) => {
  const {
    consume: { agoricNames, agoricNamesAdmin, chainStorage, chainTimerService, zoe },
    // @ts-expect-error dynamic extension to the promise space — the contract KIT (holds adminFacet) for #90 upgrades
    produce: { ownershipRegistryKit: produceKit },
    instance: {
      // @ts-expect-error dynamic extension to the promise space
      produce: { ownershipRegistry: produceInstance },
    },
  } = permittedPowers;
  const { demo } = config.options;

  const installation = await E(agoricNames).lookup('installation', 'ownershipRegistry');
  // the public, tamper-evident projection root: published.moimoiOwnership.<account>
  const storageNode = await E(chainStorage).makeChildNode('moimoiOwnership');

  const { instance, adminFacet } = await E(zoe).startInstance(
    installation,
    harden({}), // no issuers — authority is a signature, not a seat
    harden({}),
    harden({ timerService: chainTimerService, storageNode }),
  );
  produceInstance.reset();
  produceInstance.resolve(instance);
  // ADR 0074 §20 (#90) — stash the contract KIT (instance + adminFacet) so a later core-eval can UPGRADE the
  // contract (E(adminFacet).upgradeContract) and prove the durable subjects survive the reincarnation.
  produceKit.reset();
  produceKit.resolve(harden({ instance, adminFacet }));
  // NB: no explicit agoricNamesAdmin.lookupAdmin('instance').update() here — the `instance: {produce}`
  // permit above already registers this into agoricNames when produceInstance.resolve() runs. A redundant
  // second update() to the same NameAdmin silently rejects on this chain and kills the rest of this
  // behavior before it reaches its console.log — found live 2026-11-30, see ADR 0165 follow-up.
  void agoricNamesAdmin;

  if (demo) {
    const pf = await E(zoe).getPublicFacet(instance);
    const r = await E(pf).register({ accountId: demo.accountId, ownerPub: demo.ownerPub, sig: demo.sig });
    console.log('ownershipRegistry demo register', demo.accountId, '→', JSON.stringify(r));
  }
  console.log('ownershipRegistry started + published to agoricNames.instance');
};
harden(startOwnershipRegistry);

export const getManifestForOwnership = ({ restoreRef }, options) =>
  harden({
    manifest: {
      [startOwnershipRegistry.name]: {
        consume: { agoricNames: true, agoricNamesAdmin: true, chainStorage: true, chainTimerService: true, zoe: true },
        produce: { ownershipRegistryKit: true }, // #90 — stash the adminFacet for upgrades
        instance: { produce: { ownershipRegistry: true } },
      },
    },
    installations: { ownershipRegistry: restoreRef(options.ownershipRef) },
    options,
  });
