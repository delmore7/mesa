import { defineConfig } from "vite";

export default defineConfig({
  build: {
    lib: {
      entry: "src/index.ts",
      formats: ["es"],
      fileName: () => "workflow-embed.js",
    },
    sourcemap: false,
    emptyOutDir: true,
  },
});
