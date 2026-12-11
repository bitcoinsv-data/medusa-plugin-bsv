import { MemoryStore } from "../../modules/bsv-payment/__tests__/memory-store"
import { addressAt, XPUB } from "../../providers/bsv/core/__tests__/helpers"
import { runDoctor } from "../bsv-doctor"

const API_KEY = "cg-merchant-secret"

function doctor(answers: { bitails?: number; xpub?: string } = {}) {
  const lines: string[] = []
  const options = {
    xpub: answers.xpub ?? XPUB,
    chainProviders: ["bitails"],
    priceProviders: [{ name: "coingecko", apiKey: API_KEY }],
  }
  const container = {
    resolve: (key: string) => {
      if (key === "configModule") {
        return {
          modules: [
            {
              resolve: "@medusajs/medusa/payment",
              options: {
                providers: [{ resolve: "@bitcoinsv-data/medusa-plugin-bsv/providers/bsv", id: "bsv", options }],
              },
            },
          ],
        }
      }

      if (key === "query") {
        return { graph: async () => ({ data: [{ currency_code: "usd" }, { currency_code: "USD" }] }) }
      }

      throw new Error(`Could not resolve '${key}'`)
    },
  }
  const fetch = jest.fn(async (url: string) => {
    const reply = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

    if (url.startsWith("https://api.bitails.io/network/info")) {
      return answers.bitails ? reply(answers.bitails, { error: "down" }) : reply(200, { blocks: 900_000 })
    }

    if (url.startsWith("https://api.coingecko.com/api/v3/simple/price")) {
      return reply(200, {
        "bitcoin-cash-sv": { usd: 21.5, last_updated_at: Math.floor(Date.now() / 1000) },
      })
    }

    return reply(404, {})
  })
  const store = new MemoryStore()

  return {
    lines,
    run: () =>
      runDoctor({
        container: container as never,
        print: (line) => lines.push(line),
        fetch: fetch as never,
        store: () => store,
      }),
  }
}

describe("bsv-doctor", () => {
  afterEach(() => {
    process.exitCode = undefined
  })

  it("prints one line per check and says the setup is ready", async () => {
    const { lines, run } = doctor()

    expect(await run()).toBe(true)
    expect(lines).toEqual([
      "xpub: present-redacted",
      "database: reachable",
      "provider pp_bsv_bsv: present",
      "network: Mainnet",
      `address 0/0: ${addressAt(0)}`,
      "chain service bitails: reachable",
      "price source coingecko (USD): reachable",
      "BSV is ready.",
    ])
    expect(process.exitCode).toBeUndefined()
  })

  it("marks a failed check and exits nonzero", async () => {
    const { lines, run } = doctor({ bitails: 503 })

    expect(await run()).toBe(false)
    expect(lines).toContain("chain service bitails: FAILED - The data service answered 503")
    expect(lines.at(-1)).toBe("BSV is not ready: fix each FAILED line above.")
    expect(process.exitCode).toBe(1)
  })

  it("fails the network line for a key it cannot read, and does not call it Mainnet", async () => {
    const { lines, run } = doctor({ xpub: "xpub123" })

    expect(await run()).toBe(false)
    expect(lines).toContainEqual(expect.stringMatching(/^network: FAILED - Invalid wallet format: /))
    expect(lines).not.toContain("network: Mainnet")
    expect(lines.at(-1)).toBe("BSV is not ready: fix each FAILED line above.")
  })

  it("names only the BSV providers Medusa has enabled when none is configured", async () => {
    const lines: string[] = []
    const listPaymentProviders = jest.fn(async (filters: { is_enabled?: boolean } = {}) =>
      [{ id: "pp_bsv_old", is_enabled: false }].filter(
        (provider) => filters.is_enabled === undefined || provider.is_enabled === filters.is_enabled
      )
    )
    const container = {
      resolve: (key: string) => {
        if (key === "configModule") {
          return { modules: [] }
        }

        if (key === "payment") {
          return { listPaymentProviders }
        }

        if (key === "query") {
          return { graph: async () => ({ data: [] }) }
        }

        throw new Error(`Could not resolve '${key}'`)
      },
    }
    const store = new MemoryStore()

    expect(
      await runDoctor({ container: container as never, print: (line) => lines.push(line), store: () => store })
    ).toBe(false)
    expect(listPaymentProviders).toHaveBeenCalledWith({ is_enabled: true })
    expect(lines).toContain("provider pp_bsv_bsv: FAILED - Plugin not configured yet")
    expect(lines.join("\n")).not.toContain("pp_bsv_old")
  })

  it("never prints the key or a service key", async () => {
    const { lines, run } = doctor({ bitails: 503 })

    await run()

    const text = lines.join("\n")

    expect(text).not.toContain(XPUB)
    expect(text).not.toContain(API_KEY)
  })
})
