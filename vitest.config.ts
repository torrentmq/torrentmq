import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node", // WebCrypto + our own WebSocket/RTC stubs; no DOM needed
    include: ["test/**/*.test.ts"],
    setupFiles: ["test/setup/globals.ts"],
    testTimeout: 20_000,
    hookTimeout: 20_000,
    pool: "forks", // native WebRTC addons dislike worker threads
    restoreMocks: true,
    unstubGlobals: true,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/torrent-types.ts", "src/index.ts"],
      reporter: ["text", "html"],
    },
  },
});
