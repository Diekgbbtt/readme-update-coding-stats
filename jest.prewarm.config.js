export default {
  clearMocks: true,
  transform: {},
  testEnvironment: "node",
  coverageProvider: "v8",
  testMatch: ["<rootDir>/tests/e2e/prewarm/**/*.test.js"],
  setupFiles: ["<rootDir>/tests/e2e/prewarm/harness/setup.js"],
  testTimeout: 30_000,
};
