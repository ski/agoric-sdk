/* global E */
// Core-eval proposal to start the attention-pool Zoe contract (ADR 0170, #593/#598)
// and publish instanceBoardId / brandBoardId to `published.moimoiAttentionPoolMeta`.
const BUNDLE_ID = '__BUNDLE_ID__';

const run = async (powers) => {
  const {
    consume: { zoe, agoricNames, board, chainStorage, namesByAddress },
    produce: { attentionPoolKit },
  } = powers;

  const istIssuer = await E(agoricNames).lookup('issuer', 'IST');
  const istBrand = await E(agoricNames).lookup('brand', 'IST');
  const installation = await E(zoe).installBundleID(BUNDLE_ID);

  const rootNode = await E(chainStorage).makeChildNode('moimoiAttentionPool');
  const metaNode = await E(chainStorage).makeChildNode('moimoiAttentionPoolMeta');

  const kit = await E(zoe).startInstance(
    installation,
    { Asset: istIssuer },
    undefined,
    { storageNode: rootNode, namesByAddress },
  );

  attentionPoolKit.resolve(kit);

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
