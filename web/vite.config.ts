import path from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import fs from "node:fs";
import { defineConfig, type Plugin } from "vite";
import { renderApps, renderDraft, renderReceipts, renderReplay } from "./site/render.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

// Two outputs from one workspace, both committed, so nobody running AgentLinx needs a build:
//
//   vite build              the app (dashboard, or the demo when there is no session) into
//                           ../ui-dist, which ships in the npm package and the CLI serves as is.
//   vite build --mode site  the public website (homepage at index.html, the demo at demo.html)
//                           into ../site, which GitHub Pages serves. It never ships in the npm
//                           package, so changing the homepage never changes the tested tarball.
//
// Relative base, so both work at "/" and under any static path (jsbonsai.github.io/agentlinx/).
/** The homepage's evidence sections, rendered into static HTML at build time from the run data. */
function homepageEvidence(): Plugin {
  const read = (f: string) => JSON.parse(fs.readFileSync(path.join(here, "src", "home", f), "utf8"));
  return {
    name: "agentlinx-homepage-evidence",
    transformIndexHtml: {
      order: "pre",
      handler(html, ctx) {
        if (!ctx.filename.endsWith(path.join("site", "index.html"))) return html;
        const receipts = read("receipts.json");
        const replay = read("replay-data.json");
        const out = html
          .replace("<!--@draft-->", renderDraft(receipts))
          .replace("<!--@apps-->", renderApps(receipts))
          .replace("<!--@replay-->", renderReplay(replay))
          .replace("<!--@receipts-->", renderReceipts(receipts));
        if (out.includes("<!--@")) throw new Error("homepage: an evidence placeholder was left unrendered");
        return out;
      },
    },
  };
}

export default defineConfig(({ mode }) => {
  const site = mode === "site";
  return {
    base: "./",
    root: site ? path.join(here, "site") : here,
    plugins: site ? [homepageEvidence(), react(), tailwindcss()] : [react(), tailwindcss()],
    build: {
      rollupOptions: {
        input: (site
          ? { index: path.join(here, "site", "index.html"), demo: path.join(here, "site", "demo.html") }
          : { index: path.join(here, "index.html") }) as Record<string, string>,
      },
      outDir: path.join(here, "..", site ? "site" : "ui-dist"),
      emptyOutDir: true,
      sourcemap: false,
      chunkSizeWarningLimit: 900,
    },
    server: {
      port: 5273,
      fs: { allow: [here] },
      // `npm run dev` against a running `agentlinx up --ui --ui-port 47980`: API calls go there.
      proxy: { "/api": "http://127.0.0.1:47980" },
    },
  };
});
