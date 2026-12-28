import { defineConfig } from "vitest/config";

// Only the oracles, for `oracle-gaps`, which runs them again for every change it makes to `src`.
export default defineConfig({ test: { include: ["tests/oracles/**/*.oracle.test.ts"] } });
