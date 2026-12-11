import { PLUGIN_VERSION } from "../version"

describe("PLUGIN_VERSION", () => {
  it("is the version in package.json", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    expect(PLUGIN_VERSION).toBe(require("../../../../../package.json").version)
  })
})
