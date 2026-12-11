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

  it("binds the connection Medusa registers on every module's container, with no dependencies in the config", () => {
    const { createMedusaContainer } = require("@medusajs/framework/utils")
    const { asFunction, asValue } = require("awilix")
    const connection = knexLike()
    const app = createMedusaContainer()

    app.register("__pg_connection__", asValue(connection))

    // As Medusa's module loader builds the payment module's container.
    const local = createMedusaContainer()

    local.register(
      "__pg_connection__",
      asFunction(() => app.resolve("__pg_connection__", { allowUnregistered: true }))
    )

    bindContainer(local.cradle)

    expect(hasConnection()).toBe(true)
    expect(sharedStore()).toBeDefined()
  })

  it("says what is missing when no connection was handed over", () => {
    expect(() => sharedStore()).toThrow(
      "The BSV payment plugin has not been handed Medusa's database connection."
    )
  })
})
