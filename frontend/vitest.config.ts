/**
 * 単体テスト用。★vite.config.ts とは別ファイルにしてある
 * （vitest は vitest.config.* を優先し、vite dev/build は vite.config.ts を見る。
 *   開発サーバの挙動には一切触らない）。
 */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
    globals: false,
    reporters: ["default"],
  },
});
