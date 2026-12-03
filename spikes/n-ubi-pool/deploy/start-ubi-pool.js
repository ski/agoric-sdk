/* global E */
// Core-eval proposal to start the ADR 0149 / ADR 0150 Zoe UBI Pool contract
// and publish instanceBoardId / brandBoardId to `published.moimoiUbiPoolMeta`.
const BUNDLE_ID = '__BUNDLE_ID__';

const run = async (powers) => {
  const {
    consume: { zoe, agoricNames, board, chainStorage, chainTimerService, namesByAddress },
    produce: { ubiPoolKit },
  } = powers;

  const istIssuer = await E(agoricNames).lookup('issuer', 'IST');
  const istBrand = await E(agoricNames).lookup('brand', 'IST');
  const installation = await E(zoe).installBundleID(BUNDLE_ID);

  const rootNode = await E(chainStorage).makeChildNode('moimoiUbiPool');
  const metaNode = await E(chainStorage).makeChildNode('moimoiUbiPoolMeta');

  const kit = await E(zoe).startInstance(
    installation,
    { Asset: istIssuer },
    undefined,
    { storageNode: rootNode, timerService: chainTimerService, namesByAddress },
  );

  ubiPoolKit.resolve(kit);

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
