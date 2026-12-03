// @ts-check
/**
 * Core-eval proposal: start the ammPool contract (ADR 0106) on the live chain — the PERMISSIONLESS multi-pool
 * constant-product AMM. One Zoe instance manages all pools as internal state (the feedMarket / editionMarket
 * factory shape). Unlike feedMarket, NO issuer is bound at instantiation — pools are opened dynamically for
 * ANY two issuers via `makeOpenPoolInvitation`, so the protocol never chooses which pairings exist (§3.1).
 * `chainStorage` is for the per-pool vstorage projection; `board` lets the contract mint a real board ID for
 * each pool's LP brand at open time, so an off-chain caller (the relay) can build a valid withdraw offer's
 * slots without the LP brand ever having been registered in agoricNames. No `namesByAddress` — nothing here
 * pays out to an external address, every interaction is a direct Zoe offer. Paired with build-amm-start.js.
 *
 * BOARD WIRING (issue #238): `moimoi-bootstrap-config.json` never runs the standard `produceBoard` bootstrap
 * behavior (packages/vats/src/core/basic-behaviors.js), so the generic `consume.board` promise-space slot
 * never resolves in this custom chain — it's simply absent from `permittedPowers.consume`, not a pending
 * promise. `produceBoard` itself does nothing magic: it reads the "board" NAMED VAT
 * (`namedVat.consume.board`, from `moimoi-bootstrap-config.json`'s own vats list) and calls
 * `E(vatBoard).getBoard()`. Replicated directly here instead, bypassing the need for `produceBoard` to have
 * ever run.
 */
import { E } from '@endo/far';

export const startAmmPool = async (permittedPowers, config) => {
  const {
    consume: { agoricNames, agoricNamesAdmin, chainStorage, zoe },
    namedVat: {
      consume: { board: vatBoard },
    },
    instance: {
      // @ts-expect-error dynamic extension to the promise space
      produce: { ammPool: produceInstance },
    },
  } = permittedPowers;
  void config;

  const board = await E(vatBoard).getBoard();
  const installation = await E(agoricNames).lookup('installation', 'ammPool');
  const storageNode = await E(chainStorage).makeChildNode('moimoiAmmPool');

  const { instance } = await E(zoe).startInstance(
    installation,
    harden({}), // no issuers at instantiation — every pool's pair is registered later via openPool
    harden({}),
    harden({ storageNode, board }),
  );
  produceInstance.reset();
  produceInstance.resolve(instance);
  // NB: no explicit agoricNamesAdmin.lookupAdmin('instance').update() � the `instance: {produce}`
  // permit already registers this; a redundant second update() silently kills the rest of this
  // behavior on this chain (found live 2026-11-30).
  void agoricNamesAdmin;
  console.log('ammPool started + published to agoricNames.instance');
};
harden(startAmmPool);

export const getManifestForAmmPool = ({ restoreRef }, options) =>
  harden({
    manifest: {
      [startAmmPool.name]: {
        consume: { agoricNames: true, agoricNamesAdmin: true, chainStorage: true, zoe: true },
        namedVat: { consume: { board: 'board' } },
        instance: { produce: { ammPool: true } },
      },
    },
    installations: { ammPool: restoreRef(options.ammPoolRef) },
    options,
  });
