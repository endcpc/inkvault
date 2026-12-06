import { defineConfig } from "vite";
import preact from "@preact/preset-vite";
import { cloudflare } from "@cloudflare/vite-plugin";

export default defineConfig({
  plugins: [preact(), cloudflare({ viteEnvironment: { name: "worker" }, remoteBindings: false })],
  environments: {
    worker: {
      build: {
        sourcemap: true,
      },
    },
  },
  build: {
    target: "es2022",
  },
  // cors: false — Vite's CORS middleware would answer OPTIONS itself, hiding the Worker's WebDAV
  // OPTIONS response (DAV: 1, 2) from clients like Finder / Windows during local dev.
  server: {
    port: 5173,
    cors: false,
  },
  preview: {
    cors: false,
  },
});
