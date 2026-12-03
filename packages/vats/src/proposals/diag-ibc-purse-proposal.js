// @ts-check
/**
 * One-shot diagnostic (issue #252 follow-up): read the ERTP-level current amount of bootstrap's IBCUIST
 * purse directly via the bank manager, bypassing the wallet UI's published snapshot entirely, to determine
 * whether the vpurse itself is out of sync with the real bank balance or whether some other layer is at fault.
 */
import { E } from '@endo/far';

export const diagIbcPurse = async (permittedPowers, { options }) => {
  const {
    consume: { bankManager, chainStorage },
  } = permittedPowers;
  const { address, brandBoardId } = options;
  const {
    namedVat: {
      consume: { board: vatBoard },
    },
  } = permittedPowers;
  const board = await E(vatBoard).getBoard();
  const brand = await E(board).getValue(brandBoardId);

  const bankMgr = await bankManager;
  const bank = await E(bankMgr).getBankForAddress(address);
  const purse = await E(bank).getPurse(brand);
  const amount = await E(purse).getCurrentAmount();
  const storageNode = await E(chainStorage).makeChildNode('diagIbcPurse');
  await E(storageNode).setValue(JSON.stringify({ address, currentAmount: String(amount.value) }));
  console.log(`diag-ibc-purse: address=${address} brand=IBCUIST currentAmount=${JSON.stringify(amount)}`);
};
harden(diagIbcPurse);

export const getManifestForDiagIbcPurse = (_powers, options) =>
  harden({
    manifest: {
      [diagIbcPurse.name]: {
        consume: { bankManager: true, chainStorage: true },
        namedVat: { consume: { board: 'board' } },
      },
    },
    options,
  });
