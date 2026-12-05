import { bindContainer, hasConnection, sharedStore } from "../runtime"

const RUNTIME = Symbol.for("bitcoinsv-data.medusa-plugin-bsv.runtime")

const knexLike = () => Object.assign(() => undefined, { raw: jest.fn(), transaction: jest.fn() })

describe("runtime", () => {
  beforeEach(() => {
    delete (globalThis as any)[RUNTIME]
  })

  it("takes the connection from a provider's container, where a missing key throws", () => {
    const connection = knexLike()
    const cradle = new Proxy(
      {},
      {
        get(_target, key) {
          if (key === "__pg_connection__") {
            return connection
          }

          throw new Error(`Could not resolve '${String(key)}'`)
        },
      }
    )

    expect(hasConnection()).toBe(false)
    bindContainer(cradle)
    expect(hasConnection()).toBe(true)
    expect(sharedStore()).toBeDefined()
  })

  it("takes the connection from a container with resolve, keeping its own this", () => {
    const connection = knexLike()
    const container = {
      registry: { __pg_connection__: connection } as Record<string, unknown>,
      resolve(key: string) {
        return this.registry[key]
      },
    }

    bindContainer(container)

    expect(hasConnection()).toBe(true)
  })

  it("keeps the first connection and ignores containers without one or with something else", () => {
    const first = knexLike()

    bindContainer({ __pg_connection__: first, resolve: () => undefined })
    bindContainer({ __pg_connection__: knexLike(), resolve: () => undefined })
    bindContainer({ resolve: () => "not a connection" })
    bindContainer({})

    expect((globalThis as any)[RUNTIME].connection).toBe(first)
  })

  it("explains what to do when no connection was handed over", () => {
    expect(() => sharedStore()).toThrow(/dependencies/)
  })
})
