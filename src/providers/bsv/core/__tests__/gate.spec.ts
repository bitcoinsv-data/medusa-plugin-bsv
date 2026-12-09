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
  it("passes when two operators agree on the output and the block", () => {
    const result = verdict([answer("whatsonchain"), answer("bananablocks")])

    expect(result).toEqual({
      ok: true,
      heights: new Map([["tx1:0", 500]]),
      unconfirmed: new Set(),
      passed: new Set(["tx1:0"]),
      unlisted: new Set(),
    })
  })

  it("reports an output two operators both list in no block", () => {
    const result = verdict([
      answer("whatsonchain", { height: null, blockHash: undefined, confirmations: undefined }),
      answer("bananablocks", { height: null, blockHash: undefined, confirmations: undefined }),
    ])

    expect(result.ok).toBe(false)
    expect([...result.unconfirmed]).toEqual(["tx1:0"])
    expect(result.heights.size).toBe(0)
  })

  it("does not report it when only one operator says unconfirmed", () => {
    const result = verdict([
      answer("whatsonchain", { height: null, blockHash: undefined, confirmations: undefined }),
      answer("bananablocks"),
    ])

    expect(result.unconfirmed.size).toBe(0)
  })

  it("does not pass on one operator", () => {
    const result = verdict([answer("whatsonchain")])

    expect(result.ok).toBe(false)
    expect(result.heights.size).toBe(0)
  })

  it("does not pass with no answer at all", () => {
    expect(captureVerdict([output], new Map(), SCRIPT, settings).ok).toBe(false)
  })

  it("never counts the same operator twice, so a copy of one answer is not a second opinion", () => {
    // One reading listed twice, as a shared transaction cache would give it.
    const result = verdict([answer("whatsonchain"), answer("whatsonchain")])

    expect(result.ok).toBe(false)
  })

  it("does not pass when the operators give different heights", () => {
    const result = verdict([
      answer("whatsonchain"),
      answer("bananablocks", { height: 499, blockHash: "hash499" }),
    ])

    expect(result.ok).toBe(false)
    expect(result.heights.size).toBe(0)
  })

  it("does not pass when the block hashes differ at the same height", () => {
    const result = verdict([answer("whatsonchain"), answer("bitails", { blockHash: "other" })])

    expect(result.ok).toBe(false)
    expect(result.heights.size).toBe(0)
  })

  it("passes when one operator gives no block hash and the other does", () => {
    expect(verdict([answer("whatsonchain"), answer("bitails", { blockHash: undefined })]).ok).toBe(true)
  })

  it("does not pass when an operator has another script at that output", () => {
    const result = verdict([
      answer("whatsonchain"),
      answer("bananablocks", { vouts: [{ n: 0, satoshis: 100_000, script: OTHER_SCRIPT }] }),
    ])

    expect(result.ok).toBe(false)
  })

  it("does not pass when an operator has other satoshis at that output", () => {
    const result = verdict([
      answer("whatsonchain"),
      answer("bananablocks", { vouts: [{ n: 0, satoshis: 99_999, script: SCRIPT }] }),
    ])

    expect(result.ok).toBe(false)
  })

  it("does not pass when an operator does not list that output number", () => {
    const result = verdict([
      answer("whatsonchain"),
      answer("bananablocks", { vouts: [{ n: 1, satoshis: 100_000, script: SCRIPT }] }),
    ])

    expect(result.ok).toBe(false)
  })

  it("does not pass when the second operator has it unconfirmed", () => {
    const result = verdict([
      answer("whatsonchain"),
      answer("bananablocks", { height: null, blockHash: undefined, confirmations: 0 }),
    ])

    expect(result.ok).toBe(false)
  })

  it("does not pass when an operator's own confirmations are below the setting", () => {
    const result = verdict([answer("whatsonchain"), answer("bananablocks", { confirmations: 1 })])

    expect(result).toEqual(expect.objectContaining({ ok: false }))
    // They still agree on the block, so the height is followed.
    expect(result.heights.get("tx1:0")).toBe(500)
  })

  it("does not pass when an operator gives no confirmations", () => {
    expect(verdict([answer("whatsonchain"), answer("bananablocks", { confirmations: undefined })]).ok).toBe(false)
  })

  it("passes at one confirmation when the setting is 1", () => {
    const result = verdict(
      [answer("whatsonchain", { confirmations: 1 }), answer("bitails", { confirmations: 1 })],
      [output],
      { confirmations: 1 }
    )

    expect(result.ok).toBe(true)
  })

  it("needs every counted output to pass, and each by two operators", () => {
    const second: GateOutput = { id: "tx2:1", txid: "tx2", vout: 1, satoshis: 5_000 }
    const both = new Map<string, OperatorFact[]>([
      ["tx1", [answer("whatsonchain"), answer("bananablocks")]],
      [
        "tx2",
        [
          answer("whatsonchain", { txid: "tx2", vouts: [{ n: 1, satoshis: 5_000, script: SCRIPT }] }),
        ],
      ],
    ])

    const result = captureVerdict([output, second], both, SCRIPT, settings)

    expect(result.ok).toBe(false)
    // The first transaction's agreed height is still reported.
    expect(result.heights).toEqual(new Map([["tx1:0", 500]]))
  })

  it("reports a reorg: stored height 500, operators agree on 501", () => {
    const moved = { height: 501, blockHash: "hash501", confirmations: 1 }
    const result = verdict([answer("whatsonchain", moved), answer("bananablocks", moved)])

    expect(result.ok).toBe(false)
    expect(result.heights.get("tx1:0")).toBe(501)
  })

  describe("sorting the outputs for a settlement on the confirmed ones", () => {
    const second: GateOutput = { id: "tx2:1", txid: "tx2", vout: 1, satoshis: 5_000 }
    const tx2 = (operator: OperatorFact["operator"], overrides: Partial<OperatorFact["fact"]> = {}) =>
      answer(operator, { txid: "tx2", vouts: [{ n: 1, satoshis: 5_000, script: SCRIPT }], ...overrides })

    it("marks an output fewer than two services list, and none lists differently, as unlisted", () => {
      for (const list of [[], [tx2("whatsonchain")], [tx2("electrumr", { height: 700, blockHash: "other" })]]) {
        const result = captureVerdict(
          [output, second],
          new Map([["tx1", [answer("whatsonchain"), answer("bananablocks")]], ["tx2", list]]),
          SCRIPT,
          settings
        )

        expect(result.ok).toBe(false)
        expect(result.passed).toEqual(new Set(["tx1:0"]))
        expect(result.unlisted).toEqual(new Set(["tx2:1"]))
      }
    })

    it("a single answer with another amount, script or number is a disagreement, not unlisted", () => {
      for (const vouts of [
        [{ n: 1, satoshis: 4_000, script: SCRIPT }],
        [{ n: 1, satoshis: 5_000, script: OTHER_SCRIPT }],
        [{ n: 2, satoshis: 5_000, script: SCRIPT }],
      ]) {
        const result = captureVerdict(
          [output, second],
          new Map([["tx1", [answer("whatsonchain"), answer("bananablocks")]], ["tx2", [tx2("whatsonchain", { vouts })]]]),
          SCRIPT,
          settings
        )

        expect(result.unlisted.size).toBe(0)
        expect(result.ok).toBe(false)
      }
    })

    it("a disagreement on one output is reported before a missing service on another", () => {
      const result = captureVerdict(
        [second, output],
        new Map([
          ["tx1", [answer("whatsonchain"), answer("bananablocks", { height: 499, blockHash: "hash499" })]],
          ["tx2", []],
        ]),
        SCRIPT,
        settings
      )

      expect(result.ok).toBe(false)
      expect(result.unlisted).toEqual(new Set(["tx2:1"]))
      expect(result.passed.size).toBe(0)
    })
  })

  describe("with 0 confirmations", () => {
    const mempool = (operator: OperatorFact["operator"]) =>
      answer(operator, { height: null, blockHash: undefined, confirmations: undefined })

    it("passes when two operators list the payment with our script and amount, in no block", () => {
      const result = verdict([mempool("whatsonchain"), mempool("bananablocks")], [output], { confirmations: 0 })

      expect(result.ok).toBe(true)
      expect([...result.passed]).toEqual(["tx1:0"])
    })

    it("passes when one operator has it in a block and the other in the mempool", () => {
      expect(verdict([answer("whatsonchain"), mempool("bananablocks")], [output], { confirmations: 0 }).ok).toBe(true)
    })

    it("does not pass on one operator", () => {
      expect(verdict([mempool("whatsonchain")], [output], { confirmations: 0 }).ok).toBe(false)
    })

    it("does not pass when the operators name two different blocks", () => {
      const result = verdict(
        [answer("whatsonchain"), answer("bananablocks", { height: 499, blockHash: "hash499" })],
        [output],
        { confirmations: 0 }
      )

      expect(result.ok).toBe(false)
    })

    it("does not pass when an operator lists another amount", () => {
      const result = verdict(
        [mempool("whatsonchain"), answer("bananablocks", { vouts: [{ n: 0, satoshis: 99_999, script: SCRIPT }] })],
        [output],
        { confirmations: 0 }
      )

      expect(result.ok).toBe(false)
    })
  })

  it("passes with three operators only when all three agree", () => {
    expect(verdict([answer("whatsonchain"), answer("bananablocks"), answer("bitails")]).ok).toBe(true)
    expect(
      verdict([answer("whatsonchain"), answer("bananablocks"), answer("bitails", { height: 498 })]).ok
    ).toBe(false)
  })
})
