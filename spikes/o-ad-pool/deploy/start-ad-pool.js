/* global E */
// Core-eval proposal to start the ADR 0151 Zoe Ad Pool contract
// and publish instanceBoardId / brandBoardId to `published.moimoiAdPoolMeta`.
const BUNDLE_ID = '__BUNDLE_ID__';

const run = async (powers) => {
  const {
    consume: { zoe, agoricNames, board, chainStorage, chainTimerService, namesByAddress },
    produce: { adPoolKit },
  } = powers;

  const istIssuer = await E(agoricNames).lookup('issuer', 'IST');
  const istBrand = await E(agoricNames).lookup('brand', 'IST');
  const installation = await E(zoe).installBundleID(BUNDLE_ID);

  const rootNode = await E(chainStorage).makeChildNode('moimoiAdPool');
  const metaNode = await E(chainStorage).makeChildNode('moimoiAdPoolMeta');

  const kit = await E(zoe).startInstance(
    installation,
    { Asset: istIssuer },
    undefined,
    { storageNode: rootNode, timerService: chainTimerService, namesByAddress },
  );

  adPoolKit.resolve(kit);

  const instanceBoardId = await E(board).getId(kit.instance);
  const brandBoardId = await E(board).getId(istBrand);
  await E(metaNode).setValue(
    JSON.stringify({
      instanceBoardId,
      brandBoardId,
      asset: 'IST',
    }),
  );
};

run;
