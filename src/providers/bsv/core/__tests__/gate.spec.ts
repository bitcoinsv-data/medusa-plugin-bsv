import { OperatorFact } from "../../utils/chain/reader"
import { captureVerdict, GateOutput } from "../gate"

const SCRIPT = "76a914492558fb8ca71a3591316d095afc0f20ef7d42f788ac"
const OTHER_SCRIPT = "76a9143d0e5368bdadddca108a0fe44739919274c726c788ac"
const settings = { confirmations: 2 }
const output: GateOutput = { id: "tx1:0", txid: "tx1", vout: 0, satoshis: 100_000 }

const answer = (
  operator: OperatorFact["operator"],
  overrides: Partial<OperatorFact["fact"]> = {}
): OperatorFact => ({
  operator,
  fact: {
    txid: "tx1",
    height: 500,
    blockHash: "hash500",
    confirmations: 2,
    vouts: [{ n: 0, satoshis: 100_000, script: SCRIPT }],
    ...overrides,
  },
})
const facts = (...list: OperatorFact[]) => new Map([["tx1", list]])
const verdict = (list: OperatorFact[], outputs = [output], limits = settings) =>
  captureVerdict(outputs, facts(...list), SCRIPT, limits)

describe("captureVerdict", () => {
  it("passes on one answer with our script, our amount and enough confirmations", () => {
    const result = verdict([answer("whatsonchain")])

    expect(result).toEqual({
      ok: true,
      heights: new Map([["tx1:0", 500]]),
      unconfirmed: new Set(),
      passed: new Set(["tx1:0"]),
      unlisted: new Set(),
    })
  })

  it("holds on one answer with fewer confirmations than required, and follows its height", () => {
    const result = verdict([answer("bitails", { confirmations: 1 })])

    expect(result.ok).toBe(false)
    expect(result.passed.size).toBe(0)
    expect(result.heights.get("tx1:0")).toBe(500)
  })

  it("holds on an answer that gives no confirmations", () => {
    expect(verdict([answer("whatsonchain", { confirmations: undefined })]).ok).toBe(false)
  })

  it("passes at one confirmation when the setting is 1", () => {
    expect(verdict([answer("whatsonchain", { confirmations: 1 })], [output], { confirmations: 1 }).ok).toBe(true)
  })

  it("reports an output the answer lists in no block", () => {
    const result = verdict([
      answer("whatsonchain", { height: null, blockHash: undefined, confirmations: undefined }),
    ])

    expect(result.ok).toBe(false)
    expect([...result.unconfirmed]).toEqual(["tx1:0"])
    expect(result.heights.size).toBe(0)
  })

  it("does not pass with no answer at all, and marks the output unlisted", () => {
    const result = captureVerdict([output], new Map(), SCRIPT, settings)

    expect(result.ok).toBe(false)
    expect(result.unlisted).toEqual(new Set(["tx1:0"]))
  })

  it("holds when the answer lists the transaction with another amount, script or output number", () => {
    for (const vouts of [
      [{ n: 0, satoshis: 99_999, script: SCRIPT }],
      [{ n: 0, satoshis: 100_000, script: OTHER_SCRIPT }],
      [{ n: 1, satoshis: 100_000, script: SCRIPT }],
    ]) {
      const result = verdict([answer("whatsonchain", { vouts })])

      expect(result.ok).toBe(false)
      expect(result.passed.size).toBe(0)
      expect(result.unlisted.size).toBe(0)
    }
  })

  it("decides on the first answer: a later one never overrules it", () => {
    const wrong = answer("whatsonchain", { vouts: [{ n: 0, satoshis: 99_999, script: SCRIPT }] })

    expect(verdict([wrong, answer("bananablocks")]).ok).toBe(false)
    expect(verdict([answer("whatsonchain"), answer("bananablocks", { confirmations: 0 })]).ok).toBe(true)
  })

  it("needs every counted output to pass", () => {
    const second: GateOutput = { id: "tx2:1", txid: "tx2", vout: 1, satoshis: 5_000 }
    const both = new Map<string, OperatorFact[]>([
      ["tx1", [answer("whatsonchain")]],
      [
        "tx2",
        [
          answer("whatsonchain", {
            txid: "tx2",
            confirmations: 1,
            vouts: [{ n: 1, satoshis: 5_000, script: SCRIPT }],
          }),
        ],
      ],
    ])

    const result = captureVerdict([output, second], both, SCRIPT, settings)

    expect(result.ok).toBe(false)
    expect(result.passed).toEqual(new Set(["tx1:0"]))
    expect(result.heights).toEqual(new Map([["tx1:0", 500], ["tx2:1", 500]]))
  })

  it("reports a reorg: stored height 500, the answer says 501", () => {
    const result = verdict([answer("whatsonchain", { height: 501, blockHash: "hash501", confirmations: 1 })])

    expect(result.ok).toBe(false)
    expect(result.heights.get("tx1:0")).toBe(501)
  })

  describe("sorting the outputs for a settlement on the confirmed ones", () => {
    const second: GateOutput = { id: "tx2:1", txid: "tx2", vout: 1, satoshis: 5_000 }
    const tx2 = (operator: OperatorFact["operator"], overrides: Partial<OperatorFact["fact"]> = {}) =>
      answer(operator, { txid: "tx2", vouts: [{ n: 1, satoshis: 5_000, script: SCRIPT }], ...overrides })

    it("marks an output no service answered for as unlisted", () => {
      const result = captureVerdict(
        [output, second],
        new Map([["tx1", [answer("whatsonchain")]], ["tx2", []]]),
        SCRIPT,
        settings
      )

      expect(result.ok).toBe(false)
      expect(result.passed).toEqual(new Set(["tx1:0"]))
      expect(result.unlisted).toEqual(new Set(["tx2:1"]))
    })

    it("a single answer with another amount, script or number is a disagreement, not unlisted", () => {
      for (const vouts of [
        [{ n: 1, satoshis: 4_000, script: SCRIPT }],
        [{ n: 1, satoshis: 5_000, script: OTHER_SCRIPT }],
        [{ n: 2, satoshis: 5_000, script: SCRIPT }],
      ]) {
        const result = captureVerdict(
          [output, second],
          new Map([["tx1", [answer("whatsonchain")]], ["tx2", [tx2("whatsonchain", { vouts })]]]),
          SCRIPT,
          settings
        )

        expect(result.unlisted.size).toBe(0)
        expect(result.ok).toBe(false)
      }
    })
  })
})
