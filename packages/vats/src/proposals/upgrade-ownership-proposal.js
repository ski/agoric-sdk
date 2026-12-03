// @ts-check
/**
 * ADR 0074 §20 (#90) — UPGRADE the ownership-registry contract in place (a null-upgrade: same bundle), to PROVE its
 * durable subjects survive a reincarnation. Consumes the KIT stashed by start-ownership-proposal.js (holds the
 * adminFacet), re-provides the same privateArgs (timerService + the moimoiOwnership storage node), and calls
 * `E(adminFacet).upgradeContract(bundleID, privateArgs)`. After it, the previously-registered subjects must still
 * read back — that's the upgrade-durability guarantee `provideDurableMapStore(baggage)` + durable exos give.
 */
import { E } from '@endo/far';

export const upgradeOwnershipRegistry = async (permittedPowers, config) => {
  const {
    // @ts-expect-error ownershipRegistryKit is a dynamic promise-space extension (stashed at start)
    consume: { chainStorage, chainTimerService, ownershipRegistryKit },
  } = permittedPowers;
  const { bundleRef } = config.options;
  const kit = await ownershipRegistryKit;
  const storageNode = await E(chainStorage).makeChildNode('moimoiOwnership'); // same path → same projection
  const result = await E(kit.adminFacet).upgradeContract(
    bundleRef.bundleID,
    harden({ timerService: chainTimerService, storageNode }),
  );
  console.log('ownershipRegistry UPGRADED (durable subjects preserved):', JSON.stringify(result));
};
harden(upgradeOwnershipRegistry);

export const getManifestForUpgrade = ({ restoreRef: _restoreRef }, options) =>
  harden({
    manifest: {
      [upgradeOwnershipRegistry.name]: {
        consume: { chainStorage: true, chainTimerService: true, ownershipRegistryKit: true },
      },
    },
    options: { bundleRef: options.ownershipRef },
  });
