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

export type GateVerdict =
  | ({ ok: true } & GateDetail)
  | ({
      ok: false
      reason: string
      /** True when the only problem is outputs too few operators list, as opposed to a disagreement. */
      waiting: boolean
      /** True when the reason is that services which answered no longer list a transaction. */
      gone: boolean
    } & GateDetail)

const REQUIRED_OPERATORS = 2

/**
 * The capture gate. Money is taken only when two different operators, each
 * read fresh, return every counted output with our exact script and the same
 * amount, the same block height (and the same block hash when they give one),
 * and each has at least the required confirmations of its own. A single
 * answer, an answer that is a copy of another operator's, or any
 * disagreement means no capture.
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
  settings: { confirmations: number },
  /** Per transaction, how many operators answered without listing it. */
  silent: Map<string, number> = new Map()
): GateVerdict {
  const heights = new Map<string, number>()
  const unconfirmed = new Set<string>()
  const passed = new Set<string>()
  const unlisted = new Set<string>()
  let disagreement: string | undefined
  let gone: string | undefined
  let missing: string | undefined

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
      const other = answers.find((answer) => !lists(answer))

      if (other) {
        disagreement ??= `${other.operator} does not list ${output.id} as ${output.satoshis} satoshis to our address`
      } else {
        unlisted.add(output.id)

        if ((silent.get(output.txid) ?? 0) > 0) {
          gone ??= `the data services no longer list transaction ${output.txid} (${answers.length} still ${answers.length === 1 ? "does" : "do"}, two are needed)`
        } else {
          missing ??= `${output.id} was read by ${answers.length} data service${answers.length === 1 ? "" : "s"}, two are needed`
        }
      }

      continue
    }

    let problem: string | undefined

    for (const { operator, fact } of answers) {
      const match = fact.vouts.find((vout) => vout.n === output.vout)

      if (!match || match.script !== script || match.satoshis !== output.satoshis) {
        problem = `${operator} does not list ${output.id} as ${output.satoshis} satoshis to our address`
        break
      }

      if (fact.height === null) {
        problem = `${operator} has ${output.id} unconfirmed`
        break
      }

      if (fact.confirmations === undefined || fact.confirmations < settings.confirmations) {
        problem = `${operator} counts ${fact.confirmations ?? 0} confirmations for ${output.id}`
        break
      }
    }

    if (!problem && agreed === undefined) {
      problem = `the data services do not agree on the block of ${output.id}`
    }

    if (problem) {
      disagreement ??= problem
    } else {
      passed.add(output.id)
    }
  }

  const detail = { heights, unconfirmed, passed, unlisted }
  const reason = disagreement ?? gone ?? missing

  return reason
    ? {
        ok: false,
        reason,
        waiting: disagreement === undefined,
        gone: disagreement === undefined && gone !== undefined,
        ...detail,
      }
    : { ok: true, ...detail }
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
