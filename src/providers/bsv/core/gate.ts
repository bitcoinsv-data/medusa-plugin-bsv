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
  /** Outputs that passed every check, each by two operators. */
  passed: Set<string>
  /**
   * Outputs fewer than two operators still list, where none of them lists
   * the output with another script, amount or number.
   */
  unlisted: Set<string>
}

export type GateVerdict = { ok: boolean } & GateDetail

const REQUIRED_OPERATORS = 2

/**
 * The capture gate. Money is taken only when two different operators, each
 * read fresh, return every counted output with our exact script and the same
 * amount, the same block height (and the same block hash when they give one),
 * and each has at least the required confirmations of its own. A single
 * answer, an answer that is a copy of another operator's, or any
 * disagreement means no capture. With 0 confirmations a payment still in the
 * mempool passes once two operators list it with our script and amount.
 *
 * `heights` holds, per output id, the height two or more operators agree on,
 * whether or not the rest of the verdict passes, so a reorg before capture is
 * followed. `unconfirmed` holds the outputs two or more operators list with
 * our script and amount but in no block, so a reorg back to the mempool is
 * followed too. `passed` and `unlisted` sort the outputs for the caller, which
 * may settle on the passed outputs alone when they cover the amount due.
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
    // One vote per operator: a repeated name is the same opinion twice.
    const answers: OperatorFact[] = []

    for (const answer of facts.get(output.txid) ?? []) {
      if (!answers.some((item) => item.operator === answer.operator)) {
        answers.push(answer)
      }
    }

    const agreed = agreedHeight(answers)
    const lists = ({ fact }: OperatorFact) =>
      fact.vouts.some(
        (vout) =>
          vout.n === output.vout &&
          vout.script === script &&
          vout.satoshis === output.satoshis
      )

    if (agreed !== undefined) {
      heights.set(output.id, agreed)
    }

    if (
      answers.length >= REQUIRED_OPERATORS &&
      answers.every((answer) => answer.fact.height === null && lists(answer))
    ) {
      unconfirmed.add(output.id)
    }

    if (answers.length < REQUIRED_OPERATORS) {
      if (answers.some((answer) => !lists(answer))) {
        blocked = true
      } else {
        unlisted.add(output.id)
      }

      continue
    }

    // With 0 confirmations the payment may still be in the mempool.
    const mempool = settings.confirmations === 0
    const blocks = new Set(
      answers.map((answer) => answer.fact.height).filter((height) => height !== null)
    )
    const problem =
      answers.some((answer) => !lists(answer)) ||
      (mempool
        ? blocks.size > 1
        : answers.some(
            (answer) =>
              answer.fact.height === null ||
              answer.fact.confirmations === undefined ||
              answer.fact.confirmations < settings.confirmations
          ) || agreed === undefined)

    if (problem) {
      blocked = true
    } else {
      passed.add(output.id)
    }
  }

  return { ok: !blocked && !unlisted.size, heights, unconfirmed, passed, unlisted }
}

/** The block height every answer gives, when there are two operators and they agree. */
function agreedHeight(answers: OperatorFact[]): number | undefined {
  if (answers.length < REQUIRED_OPERATORS) {
    return undefined
  }

  const height = answers[0].fact.height

  if (height === null || !answers.every((item) => item.fact.height === height)) {
    return undefined
  }

  const hashes = answers.map((item) => item.fact.blockHash).filter(Boolean)

  return hashes.every((hash) => hash === hashes[0]) ? height : undefined
}
