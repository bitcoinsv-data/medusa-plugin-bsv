// Tests never open a WebSocket to anything but this machine.
const Real = globalThis.WebSocket
const LOCAL = ["127.0.0.1", "localhost", "[::1]"]

if (Real) {
  globalThis.WebSocket = class extends Real {
    constructor(url, ...rest) {
      if (!LOCAL.includes(new URL(String(url)).hostname)) {
        throw new Error(`Tests never open a WebSocket to ${new URL(String(url)).hostname}`)
      }

      super(url, ...rest)
    }
  }
}

// Nor does a test fetch from anything but this machine.
const realFetch = globalThis.fetch

if (realFetch) {
  globalThis.fetch = (input, ...rest) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url)

    if (!LOCAL.includes(url.hostname)) {
      return Promise.reject(new Error(`Tests never fetch from ${url.hostname}`))
    }

    return realFetch(input, ...rest)
  }
}
