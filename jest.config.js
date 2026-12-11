module.exports = {
  transform: {
    "^.+\\.[jt]s$": [
      "@swc/jest",
      {
        jsc: {
          parser: { syntax: "typescript", decorators: true },
          transform: {
            useDefineForClassFields: false,
            legacyDecorator: true,
            decoratorMetadata: true,
          },
          target: "ES2021",
        },
      },
    ],
  },
  testEnvironment: "node",
  setupFiles: ["<rootDir>/jest.setup.js"],
  moduleFileExtensions: ["js", "ts", "json"],
  roots: ["<rootDir>/src"],
  testMatch: ["**/*.spec.ts"],
  testPathIgnorePatterns: ["/node_modules/", "/.medusa/"],
}
