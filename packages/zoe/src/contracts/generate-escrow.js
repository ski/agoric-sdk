// @ts-check
/**
 * generate-escrow — the ESCROW rail for a priced service whose outcome is only known MINUTES LATER (#266).
 *
 * `grant-payment.js` (its sibling, ADR 0036) is atomic and immediate by design: one offer escrows the buyer's
 * Price and pays it straight out within the same call. That is correct for read-unlock / subscribe / follow,
 * where the service (issuing a cap) happens synchronously the instant payment confirms. AI generation does not
 * fit that shape: the payment must land BEFORE the compute provider is ever called (never spend real GPU money
 * on an unpaid request), but whether it SUCCEEDED is only known after an async, sometimes-failing external call.
 * Under grant-payment the money was already gone to the protocol by then — so a failed generation, a crashed
 * worker or a closed tab charged the user for nothing (#242's "paid but abandoned" gap).
 *
 * The mechanism is Zoe's own offer safety, held open longer — the exact pattern `lending-contract.js` already
 * relies on for a failed borrow (`seat.exit()` with NO reassignment returns the escrowed funds to the payer
 * automatically, with no second signed transaction):
 *   - ESCROW  → the payer's Price is escrowed and the seat is deliberately NOT exited. It stays a live offer in
 *               the payer's own smart wallet (visible at published.wallet.<addr>.current → liveOffers), which is
 *               the payer's own evidence that money is held and not yet spent.
 *   - SETTLE  → reassign the MEASURED cost to the protocol and exit the seat. Any unspent remainder of the
 *               escrow is returned by Zoe itself, in the same exit — so escrowing a CEILING and charging the
 *               real measured cost needs no refund transaction of its own.
 *   - REFUND  → exit the same seat with no reassignment at all. Zoe returns the whole escrow to the payer.
 *
 * AUTHORITY (the asymmetry is the point):
 *   - SETTLE MOVES MONEY, so it is gated — but NOT by a Zoe invitation minted into the protocol's wallet (the
 *     shape #266 originally proposed). moimoi's protocol address is a dedicated key held deliberately OFF the
 *     relay box (ADR 0105 / issue #236), so nothing online can sign as it; and a minted invitation is consumed
 *     by one offer, which would make settle a once-ever action. Instead settle is a PUBLIC invitation whose
 *     offerArgs must carry an Ed25519 signature by `settlerPub`, fixed at deploy — the same in-vat signature
 *     seam `lending-contract.js` and `cap-verify.js` already use for privileged ops here. The authority is a
 *     HELD KEY presented per-intent and verified, never a stored identity: whoever broadcasts it is irrelevant,
 *     only the signature over THIS jobId and THIS amount counts, and it cannot be replayed (a settled job is
 *     gone from the map). The payout address is fixed at deploy too, so a settle can never redirect funds —
 *     the worst a leaked settler key can do is charge a real job early, never pay itself.
 *   - REFUND IS UNGATED, deliberately. Zoe structurally guarantees an un-reassigned exit can only return funds
 *     to the seat that escrowed them, so it does not matter who triggers it — including the payer themselves,
 *     self-serve, if the worker never gets around to it. A public refund is the safety net that makes the whole
 *     escrow honest: money can always get home without the platform's cooperation.
 *
 * REFUSALS THROW. A contract cannot report anything but a scalar through an offer result — a returned
 * `{ ok: false, reason }` record reaches nobody (it lands as UNPUBLISHED), which is how a refusal can read as a
 * success. So every rejection here throws, and every OUTCOME is written to the contract's own vstorage
 * projection (`<root>/jobs/<jobId>`), which is what the worker and the payer actually read.
 *
 * Issuers:     { Price: <IST issuer> }
 * privateArgs: { namesByAddress, storageNode, protocolAddress, settlerPub }
 */
import { Far, E } from '@endo/far';
import { AmountMath } from '@agoric/ertp';
import { M } from '@agoric/store';
import { atomicRearrange, withdrawFromSeat } from '../contractSupport/index.js';
import { canon, verifySig } from './cap-verify.js';

const te = new TextEncoder();

/** The exact bytes the platform signs to authorize one settlement. Scoped to ONE job and ONE amount, so a
 *  captured signature authorizes nothing else — and nothing at all once that job has left the map. */
export const settleMsg = (jobId, value) =>
  te.encode(canon({ jobId: String(jobId), op: 'settleGeneration', value: String(value) }));

export const start = async (zcf, privateArgs) => {
  const { Price: priceBrand } = zcf.getTerms().brands;
  const { namesByAddress, storageNode, protocolAddress, settlerPub } = privateArgs;
  if (!protocolAddress) throw Error('protocolAddress required (the fixed settle destination)');
  if (!settlerPub) throw Error('settlerPub required (the key allowed to authorize a settle)');

  const safe = (id) => String(id).replace(/[^a-zA-Z0-9_-]/g, '_');
  const jobsNode = await E(storageNode).makeChildNode('jobs');
  const publish = async (jobId, v) => {
    const node = await E(jobsNode).makeChildNode(safe(jobId));
    await E(node).setValue(JSON.stringify(v));
  };
  const ist = (v) => AmountMath.make(priceBrand, BigInt(v));

  /**
   * The open escrows: jobId → { seat, escrowed }. In-vat heap state, like the loan/post registries next door.
   * A vat upgrade would drop this map while the Zoe seats themselves survive, which would leave those escrows
   * unresolvable by jobId — recorded as a known limitation rather than papered over. It is not a loss of funds
   * (the allocation is still the payer's inside Zoe), but it WOULD need a recovery path, and there isn't one
   * yet; v1 accepts that, as the rest of this spike's contracts do for their own heap state.
   */
  const open = new Map();

  const publicFacet = Far('generateEscrow', {
    /** ESCROW the price for `jobId` and HOLD IT. offerArgs: { jobId }. The seat is deliberately left open —
     *  the caller settles or refunds it later. Returns the jobId (a scalar: a record would not survive). */
    makeEscrowInvitation: () =>
      zcf.makeInvitation(
        async (payerSeat, offerArgs) => {
          try {
            const jobId = offerArgs && offerArgs.jobId;
            if (!jobId) throw Error('jobId required');
            if (open.has(jobId)) throw Error(`job ${jobId} already has an open escrow`);
            const escrowed = payerSeat.getAmountAllocated('Price', priceBrand);
            if (AmountMath.isEmpty(escrowed)) throw Error('escrow must be positive');
            open.set(jobId, harden({ seat: payerSeat, escrowed: escrowed.value }));
            // NOTE: no exit() — this is the whole point of the contract.
            await publish(jobId, { status: 'escrowed', escrowedUist: String(escrowed.value) });
            return jobId;
          } catch (err) {
            // Refuse by exiting WITH the error: Zoe hands the full give straight back, and throwing means the
            // payer's wallet records a failure instead of a success carrying an unreadable reason record.
            if (!payerSeat.hasExited()) payerSeat.exit(err);
            throw err;
          }
        },
        'escrow generation payment',
        undefined,
        M.splitRecord({ give: { Price: M.any() } }),
      ),

    /** SETTLE `jobId` at the MEASURED cost. offerArgs: { jobId, settleValue, sig } — `sig` must be an Ed25519
     *  signature by `settlerPub` over settleMsg(jobId, settleValue). Pays the protocol; Zoe returns the unspent
     *  remainder of the escrow to the payer on the same exit. */
    makeSettleInvitation: () =>
      zcf.makeInvitation(
        async (settlerSeat, offerArgs) => {
          // The settler gives and wants nothing; release their seat immediately so a throw below can never
          // strand it (the escrow seat is the only one that must stay open).
          if (!settlerSeat.hasExited()) settlerSeat.exit();
          const { jobId, settleValue, sig } = offerArgs || {};
          if (!jobId) throw Error('jobId required');
          if (settleValue === undefined || settleValue === null) throw Error('settleValue required');
          const asked = BigInt(settleValue);
          if (asked < 0n) throw Error('settleValue must be non-negative');
          if (!verifySig(settlerPub, settleMsg(jobId, asked), sig)) {
            throw Error('settle not authorized (bad or missing signature)');
          }
          const job = open.get(jobId);
          if (!job) throw Error(`no open escrow for job ${jobId}`);

          // Offer safety, same lesson grant-payment.js records: resolve the payee BEFORE taking any money. If
          // the protocol address has no depositFacet, throwing HERE leaves the escrow open and refundable
          // rather than taking the price and orphaning it.
          let facet;
          try {
            facet = await E(namesByAddress).lookup(protocolAddress, 'depositFacet');
          } catch (e) {
            throw Error(`protocol address ${protocolAddress} cannot receive (provision it first)`);
          }

          // Never charge more than was escrowed. Zoe would refuse the rearrange anyway; clamping states the
          // intent plainly and keeps a mis-measured cost from voiding a legitimate settlement.
          const settled = asked > job.escrowed ? job.escrowed : asked;
          const refunded = job.escrowed - settled;
          open.delete(jobId); // before the moves: a throw past this point must not leave a half-settled job re-settleable
          if (settled > 0n) {
            const { zcfSeat: proceeds } = zcf.makeEmptySeatKit();
            atomicRearrange(zcf, harden([[job.seat, proceeds, { Price: ist(settled) }]]));
            job.seat.exit(); // the remainder (if any) goes home with this exit — Zoe's own guarantee
            const pmt = await withdrawFromSeat(zcf, proceeds, harden({ Price: ist(settled) }));
            proceeds.exit();
            await E(facet).receive(pmt.Price);
          } else {
            job.seat.exit(); // nothing measured → nothing charged: a plain full refund
          }
          await publish(jobId, {
            status: 'settled',
            escrowedUist: String(job.escrowed),
            settledUist: String(settled),
            refundedUist: String(refunded),
          });
          return String(settled);
        },
        'settle generation payment',
      ),

    /** REFUND `jobId` — exit the escrow seat with NO reassignment, so Zoe returns the whole escrow to whoever
     *  escrowed it. Intentionally ungated: the guarantee is structural, so a stranger triggering it can only
     *  ever give the payer their own money back. offerArgs: { jobId }. */
    makeRefundInvitation: () =>
      zcf.makeInvitation(
        async (callerSeat, offerArgs) => {
          if (!callerSeat.hasExited()) callerSeat.exit();
          const jobId = offerArgs && offerArgs.jobId;
          if (!jobId) throw Error('jobId required');
          const job = open.get(jobId);
          if (!job) throw Error(`no open escrow for job ${jobId}`);
          open.delete(jobId);
          job.seat.exit(); // no rearrange: Zoe refunds the payer in full
          await publish(jobId, {
            status: 'refunded',
            escrowedUist: String(job.escrowed),
            settledUist: '0',
            refundedUist: String(job.escrowed),
          });
          return String(job.escrowed);
        },
        'refund generation payment',
      ),

    /** Is there still money held for `jobId`? A scalar, so it survives an offer result; the projection carries
     *  the detail. Lets the worker (or the payer) tell "already resolved" from "still owed a decision". */
    escrowedFor: (jobId) => {
      const job = open.get(jobId);
      return job ? String(job.escrowed) : '0';
    },
  });

  return harden({ publicFacet });
};
harden(start);
