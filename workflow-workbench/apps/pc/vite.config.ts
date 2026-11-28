import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [vue()],
  resolve: {
    dedupe: ["vue"],
  },
  server: {
    port: 5175,
    strictPort: true,
    proxy: {
      "/v1": "http://127.0.0.1:8090",
      "/healthz": "http://127.0.0.1:8090",
      "/readyz": "http://127.0.0.1:8090",
    },
  },
  preview: {
    port: 5175,
    strictPort: true,
    proxy: {
      "/v1": "http://127.0.0.1:8090",
      "/healthz": "http://127.0.0.1:8090",
      "/readyz": "http://127.0.0.1:8090",
    },
  },
  build: {
    outDir: "dist",
    sourcemap: false,
  },
});
