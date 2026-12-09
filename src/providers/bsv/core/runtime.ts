import {
  BsvStore,
  Connection,
  isConnection,
  PG_CONNECTION,
  storeFor,
} from "../../../modules/bsv-payment/store"

/** What a job, route or subscriber container offers: modules by name. */
export interface AppContainer {
  resolve(key: string): unknown
}

interface Runtime {
  connection?: Connection
  /** The first full container this process sees, for the event bus. */
  app?: AppContainer
  /** Why Medusa last refused to place the order of an address, by address. */
  placeFailures?: Map<string, string>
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

  try {
    // A provider's cradle throws on a missing key, so it never gets here.
    if (typeof source.resolve === "function") {
      runtime().app ??= source as AppContainer
    }
  } catch {
    // Not a container that can resolve modules.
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

/** A container that can resolve Medusa's modules, once a job, route or subscriber has run in this process. */
export function appContainer(): AppContainer | undefined {
  return runtime().app
}

/** Keeps the reason Medusa gave when it would not place the order of a paid address. */
export function recordPlaceFailure(address: string, error: unknown): void {
  const state = runtime()

  state.placeFailures ??= new Map()
  state.placeFailures.set(address, error instanceof Error ? error.message : String(error))
}

/** The reason of the last refusal for an address, if this process saw one. */
export function placeFailure(address: string): string | undefined {
  return runtime().placeFailures?.get(address)
}

/** Forgets the reason once Medusa placed the order. */
export function clearPlaceFailure(address: string): void {
  runtime().placeFailures?.delete(address)
}
