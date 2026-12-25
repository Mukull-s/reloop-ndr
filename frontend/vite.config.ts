import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const backendOrigin = process.env.RELOOP_BACKEND_URL || "http://127.0.0.1:3000";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/health": backendOrigin,
      "/ready": backendOrigin,
      "/api": backendOrigin,
    },
  },
  preview: {
    host: "127.0.0.1",
    port: 4173,
    proxy: {
      "/health": backendOrigin,
      "/ready": backendOrigin,
      "/api": backendOrigin,
    },
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: "./src/test/setup.ts",
    css: false,
  },
});
