import { defineConfig } from "vite";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(() => ({

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
  // the math box (mathpad.ts) is big, but it's its own file that only loads when a practice
  // test needs it, and everything here comes off the mac's own disk. so no warning about it
  build: {
    chunkSizeWarningLimit: 900,
  },
  // ready when the dev server starts. found later, in the middle of a test, vite would reload
  // the window to add it
  optimizeDeps: {
    include: ["mathlive"],
  },
}));
