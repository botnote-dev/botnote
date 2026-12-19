import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 4290,
    host: "127.0.0.1",
    // The Host header is passed through as the browser sent it (no
    // changeOrigin). The daemon refuses a cookie-authenticated write whose
    // Origin names a different host than the request, and with the Host
    // rewritten to :4280 every write from this dev server would look like one.
    proxy: {
      "/v1": { target: "http://127.0.0.1:4280" },
      "/health": { target: "http://127.0.0.1:4280" },
      "/docs": { target: "http://127.0.0.1:4280" }
    }
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false
  }
});
