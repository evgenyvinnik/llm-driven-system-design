import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    env: { LOG_LEVEL: 'silent' },
    // Integration tests stream real bytes through real servers; a loaded or briefly stalled host
    // stretches them well past the 5 s default. Only waits are lengthened, never assertions.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})
