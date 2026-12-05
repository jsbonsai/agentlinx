import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The build lands in ../ui-dist, which is committed and shipped in the npm package: the CLI
// serves those files as they are, so nobody running AgentLinx needs this workspace or a build.
// Relative base, so the same build works at "/" (the dashboard) and under any static path (the
// demo, a docs site).
export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss()],
  build: {
    // Two pages from one build: index.html is the app (dashboard, or demo when there is no
    // session), home.html is the public homepage. Host the folder statically and that is the
    // whole site.
    rollupOptions: { input: { index: "index.html", home: "home.html" } },
    outDir: "../ui-dist",
    emptyOutDir: true,
    sourcemap: false,
    chunkSizeWarningLimit: 900,
  },
  server: {
    port: 5273,
    // `npm run dev` against a running `agentlinx up --ui --ui-port 47980`: API calls go there.
    proxy: { "/api": "http://127.0.0.1:47980" },
  },
});
