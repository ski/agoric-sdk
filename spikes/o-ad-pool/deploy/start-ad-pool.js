/* global E */
/**
 * Core-eval proposal: start the ADR 0151 Zoe Ad Pool contract (re-hardened #601) and PUBLISH its instance
 * to agoricNames, so the relay can resolve it by name (`instanceBoardId('adPool')`) rather than depending on
 * a hand-maintained env fallback.
 *
 * ⚠ TWO THINGS v1 GOT WRONG, FIXED HERE (see the contract's own #601 header for the full story):
 *
 *  1. `settlerPub` is fixed at deploy, and settle pays named recipients — never the submitter's own seat.
 *     Rotating the key is a re-deploy, deliberately: the key that can move an advertiser's budget should
 *     not be changeable by anything less than a governance proposal.
 *
 *  2. `instance: { produce: { adPool } }` in the permit is what registers it in agoricNames. v1 used a
 *     plain `produce: { adPoolKit }`, which only lands in the promise space — `/name/instance/adPool`
 *     returned `boardId: null` as a result (confirmed live, same reason `ubiPool` is also unresolvable).
 *     Do NOT add an explicit `agoricNamesAdmin.lookupAdmin('instance').update()`: the permit already
 *     registers it, and a redundant second update silently kills the rest of this behavior (found live
 *     2026-11-30, per generate-escrow).
 */
const BUNDLE_ID = '__BUNDLE_ID__';
const SETTLER_PUB = '__SETTLER_PUB__';

const run = async (powers) => {
  const {
    consume: { zoe, agoricNames, agoricNamesAdmin, board, chainStorage, chainTimerService, namesByAddress },
    instance: {
      produce: { adPool: produceInstance },
    },
  } = powers;

  if (!SETTLER_PUB || SETTLER_PUB.startsWith('__')) {
    throw Error('settlerPub not substituted — refusing to start a pool nothing can settle');
  }

  const istIssuer = await E(agoricNames).lookup('issuer', 'IST');
  const istBrand = await E(agoricNames).lookup('brand', 'IST');
  const installation = await E(zoe).installBundleID(BUNDLE_ID);

  const rootNode = await E(chainStorage).makeChildNode('moimoiAdPool');
  const metaNode = await E(chainStorage).makeChildNode('moimoiAdPoolMeta');

  const { instance } = await E(zoe).startInstance(
    installation,
    { Asset: istIssuer },
    undefined,
    { storageNode: rootNode, timerService: chainTimerService, namesByAddress, settlerPub: SETTLER_PUB },
  );

  produceInstance.reset();
  produceInstance.resolve(instance);
  void agoricNamesAdmin; // see header note 2 — the permit registers it; an explicit update() breaks this

  const instanceBoardId = await E(board).getId(instance);
  const brandBoardId = await E(board).getId(istBrand);
  await E(metaNode).setValue(
    JSON.stringify({ instanceBoardId, brandBoardId, asset: 'IST', settlerPub: SETTLER_PUB }),
  );
  console.log('adPool started + published to agoricNames;', instanceBoardId);
};

run;
