import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// 開発時にバックエンドのポートを変えたいとき用（既定は §5 の 8777）。
declare const process: { env: Record<string, string | undefined> };
const API_TARGET = process.env.VITE_API_TARGET ?? "http://127.0.0.1:8777";

// バックエンドは http://127.0.0.1:8777（§5）。dev サーバは /api を素通しでプロキシする。
// バックエンドが落ちていてもプロキシは 500/ECONNREFUSED を返すだけで vite は死なない
// （フロント側で APIError として画面に出す）。
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5273,
    strictPort: false,
    proxy: {
      "/api": {
        target: API_TARGET,
        changeOrigin: false,
        // バックエンド未起動時に vite dev サーバごと落ちないようにする
        configure: (proxy) => {
          proxy.on("error", (err, _req, res) => {
            const body = JSON.stringify({
              detail: `バックエンド (${API_TARGET}) に接続できません: ${err.message}`,
            });
            const r = res as unknown as {
              writeHead?: (code: number, headers: Record<string, string>) => void;
              end?: (chunk?: string) => void;
              destroy?: () => void;
            };
            if (typeof r.writeHead === "function" && typeof r.end === "function") {
              try {
                r.writeHead(502, { "Content-Type": "application/json" });
                r.end(body);
                return;
              } catch {
                /* ヘッダ送信済みなら握り潰す */
              }
            }
            r.destroy?.();
          });
        },
      },
    },
  },
  build: {
    outDir: "dist",
    sourcemap: true,
  },
});
