import {
  BsvStore,
  Connection,
  isConnection,
  PG_CONNECTION,
  storeFor,
} from "../../../modules/bsv-payment/store"

interface Runtime {
  connection?: Connection
}

// One runtime per process, even if Medusa loads the provider, the job and the
// routes through different paths to this file.
const RUNTIME = Symbol.for("bitcoinsv-data.medusa-plugin-bsv.runtime")

function runtime(): Runtime {
  const scope = globalThis as { [RUNTIME]?: Runtime }

  scope[RUNTIME] ??= {}

  return scope[RUNTIME]
}

/** Keeps Medusa's database connection, the first one this process sees. */
export function useConnection(connection: unknown): void {
  const state = runtime()

  if (state.connection === undefined && isConnection(connection)) {
    state.connection = connection
  }
}

/**
 * Takes the connection out of a container, if it carries one. A provider gets
 * the dependency container's cradle, where a missing key throws; a route or
 * a job gets a container with `resolve`.
 */
export function bindContainer(container: unknown): void {
  const source = container as {
    resolve(key: string): unknown
    [key: string]: unknown
  }

  for (const read of [
    () => source[PG_CONNECTION],
    () => source.resolve(PG_CONNECTION),
  ]) {
    try {
      useConnection(read())
    } catch {
      // This container does not carry the connection: one seen earlier stays in use.
    }
  }
}

/** The store on Medusa's shared database connection. */
export function sharedStore(): BsvStore {
  const connection = runtime().connection

  if (!connection) {
    throw new Error(
      "The BSV payment plugin has not been handed Medusa's database connection. Add dependencies: [ContainerRegistrationKeys.PG_CONNECTION] next to resolve and options of the payment module in medusa-config.ts."
    )
  }

  return storeFor(connection)
}

export function hasConnection(): boolean {
  return runtime().connection !== undefined
}
