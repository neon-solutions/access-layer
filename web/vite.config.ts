import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/** The server that `pnpm dev` in the root starts. */
const server = `http://127.0.0.1:${process.env["PORT"] ?? 3000}`;

export default defineConfig({
  resolve: { tsconfigPaths: true },
  plugins: [
    tailwindcss(),
    // The server is access-layer itself, so the app is a static page that calls its REST API.
    tanstackStart({ spa: { enabled: true, prerender: { outputPath: "/index" } } }),
    react(),
  ],
  server: {
    proxy: Object.fromEntries(
      ["/api", "/mcp", "/.well-known", "/oauth", "/internal"].map((path) => [path, server]),
    ),
  },
});
