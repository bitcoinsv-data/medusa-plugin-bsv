import { ChainError, ClientHooks, HttpResult } from "./types"

export async function send(
  fetchImpl: typeof fetch,
  hooks: ClientHooks,
  timeoutMs: number,
  url: string,
  init: {
    method?: "GET" | "POST"
    headers?: Record<string, string>
    json?: unknown
  } = {},
  /** Statuses that are an answer, not an error. */
  accept: number[] = []
): Promise<HttpResult> {
  await hooks.gate()

  let response: Response

  try {
    response = await fetchImpl(url, {
      method: init.method ?? "GET",
      headers: {
        accept: "application/json",
        ...(init.json !== undefined ? { "content-type": "application/json" } : {}),
        ...init.headers,
      },
      body: init.json !== undefined ? JSON.stringify(init.json) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    throw new ChainError(
      `The data service did not answer: ${(error as Error).message}`,
      "network"
    )
  }

  await hooks.observe({ status: response.status, headers: response.headers })

  let body: unknown = null
  const text = await response.text().catch(() => "")

  if (text) {
    try {
      body = JSON.parse(text)
    } catch {
      body = text
    }
  }

  if (!response.ok && !accept.includes(response.status)) {
    const retryAfter = Number(response.headers.get("retry-after"))

    throw new ChainError(
      `The data service answered ${response.status}`,
      "http",
      response.status,
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
      body
    )
  }

  return { status: response.status, headers: response.headers, body }
}
