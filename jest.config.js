module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/test'],
  testMatch: ['**/*.test.js'],
  globalSetup: '<rootDir>/test/helpers/global-setup.js',
  setupFiles: ['<rootDir>/test/helpers/jest-setup.js'],
  setupFilesAfterEnv: ['<rootDir>/test/helpers/quiet-pool-log.js'],
  maxWorkers: 1,
  testTimeout: 30000,
};
