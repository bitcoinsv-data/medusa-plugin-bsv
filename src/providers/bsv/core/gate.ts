import { OperatorFact } from "../utils/chain/reader"

/** The outputs a settlement would count. */
export interface GateOutput {
  id: string
  txid: string
  vout: number
  satoshis: number
}

interface GateDetail {
  heights: Map<string, number>
  unconfirmed: Set<string>
  /** Outputs that passed every check on the answer read for them. */
  passed: Set<string>
  /** Outputs of a transaction no service answered for. */
  unlisted: Set<string>
}

export type GateVerdict = { ok: boolean } & GateDetail

/**
 * The capture gate. Each transaction is judged on the answer of the first
 * data service that answered for it: the reader asks the next service only
 * for a transaction the previous one failed on. That
 * answer must list every counted output with our exact script and amount,
 * be in a block, and have at least the required confirmations of its own.
 * An answer that lists the transaction with the output missing, or with
 * another script or amount, holds the capture: no later service overrules it.
 *
 * `heights` holds, per output id, the height of the answer, whether or not
 * the rest of the verdict passes, so a reorg before capture is followed.
 * `unconfirmed` holds the outputs the answer lists with our script and
 * amount but in no block, so a reorg back to the mempool is followed too.
 * `passed` and `unlisted` sort the outputs for the caller, which may settle
 * on the passed outputs alone when they cover the amount due.
 */
export function captureVerdict(
  outputs: GateOutput[],
  facts: Map<string, OperatorFact[]>,
  script: string,
  settings: { confirmations: number }
): GateVerdict {
  const heights = new Map<string, number>()
  const unconfirmed = new Set<string>()
  const passed = new Set<string>()
  const unlisted = new Set<string>()
  let blocked = false

  for (const output of outputs) {
    const answer = facts.get(output.txid)?.[0]

    if (!answer) {
      unlisted.add(output.id)

      continue
    }

    const { fact } = answer
    const lists = fact.vouts.some(
      (vout) =>
        vout.n === output.vout &&
        vout.script === script &&
        vout.satoshis === output.satoshis
    )

    if (fact.height !== null) {
      heights.set(output.id, fact.height)
    } else if (lists) {
      unconfirmed.add(output.id)
    }

    const problem =
      !lists ||
      fact.height === null ||
      fact.confirmations === undefined ||
      fact.confirmations < settings.confirmations

    if (problem) {
      blocked = true
    } else {
      passed.add(output.id)
    }
  }

  return { ok: !blocked && !unlisted.size, heights, unconfirmed, passed, unlisted }
}
