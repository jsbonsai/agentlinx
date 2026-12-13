import fs from "node:fs";

let cached = "";

/** This package's version, read once from the package.json next to `src/`. "unknown" if unreadable. */
export function packageVersion(): string {
  if (cached !== "") return cached;
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    cached = typeof pkg.version === "string" && /^[0-9A-Za-z.+-]{1,32}$/.test(pkg.version) ? pkg.version : "unknown";
  } catch {
    cached = "unknown";
  }
  return cached;
}
