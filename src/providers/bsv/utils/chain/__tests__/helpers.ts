import { MemoryStore } from "../../../../../modules/bsv-payment/__tests__/memory-store"
import { ChainReader, ReaderOptions } from "../reader"

export const A1 = "17fm4xevwDh3XRHv9UoqYrVgPMbwcGHsUs"
export const A1_SCRIPT = "76a914492558fb8ca71a3591316d095afc0f20ef7d42f788ac"
export const A2 = "16ZqP5Tb22KJuvSAbjNkoiZs13mmRmexZA"
export const A2_SCRIPT = "76a9143d0e5368bdadddca108a0fe44739919274c726c788ac"

export const WOC = "http://woc.test/v1/bsv/main"
export const BB = "http://bb.test/api/v1"
export const BITAILS = "http://bitails.test"

export interface Reply {
  status?: number
  body?: unknown
  headers?: Record<string, string>
}

export type Handler = (url: string, init: RequestInit) => Reply | Promise<Reply>

/** A fetch that answers from handlers and records every call. */
export function mockFetch(handlers: Record<string, Handler>) {
  const calls: { method: string; url: string; body?: any }[] = []
  const impl = (async (input: any, init: RequestInit = {}) => {
    const url = String(input)
    const key = Object.keys(handlers).find((prefix) => url.startsWith(prefix))

    calls.push({
      method: init.method ?? "GET",
      url,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    })

    if (!key) {
      return new Response("not found", { status: 404 })
    }

    const reply = await handlers[key](url, init)

    return new Response(
      reply.body === undefined ? "" : JSON.stringify(reply.body),
      { status: reply.status ?? 200, headers: reply.headers }
    )
  }) as unknown as typeof fetch

  return { fetch: impl, calls }
}

/** A clock that only moves when the code sleeps, as time does in the real world. */
export function clock(start = Date.UTC(2026, 11, 3, 12, 0, 0, 100)) {
  const state = { now: start, slept: [] as number[] }

  return {
    state,
    now: () => state.now,
    sleep: async (ms: number) => {
      state.slept.push(ms)
      state.now += ms
    },
  }
}

export function reader(
  options: Partial<ReaderOptions> & { store?: MemoryStore },
  time = clock()
) {
  const store = options.store ?? new MemoryStore()

  return {
    store,
    time,
    reader: new ChainReader({
      store,
      now: time.now,
      sleep: time.sleep,
      logger: { warn: jest.fn() },
      ...options,
    }),
  }
}

export const history = (address: string, confirmed: any[] = [], unconfirmed: any[] = [], extra: any = {}) => ({
  address,
  script: "",
  unconfirmed: { result: unconfirmed, error: extra.unconfirmedError ?? "" },
  confirmed: { result: confirmed, error: "" },
})

export const tx = (txid: string, outs: { n: number; sats: number; script: string }[]) => ({
  txid,
  vout: outs.map((out) => ({
    value: out.sats / 1e8,
    n: out.n,
    scriptPubKey: { hex: out.script, isTruncated: false },
  })),
})
