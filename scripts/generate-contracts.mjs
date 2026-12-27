import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateOpenapi } from "./openapi.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const checkOnly = process.argv.includes("--check");
const results = new Map([[path.join(root, "docs/openapi.json"), await generateOpenapi(root)]]);
if (!process.argv.includes("--openapi-only")) {
  const source = await readFile(path.join(root, "src/contracts/public.generated.ts"), "utf8");
  results.set(path.resolve(root, "../entroaxiom-site-20261101/src/content/contract.generated.ts"), source);
  results.set(path.resolve(root, "../entroaxiom-admin-20261101/src/api/types/public.generated.ts"), source);
}

for (const [target, source] of results) {
  if (checkOnly) {
    const existing = await readFile(target, "utf8").catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (existing?.replaceAll("\r\n", "\n") !== source.replaceAll("\r\n", "\n")) {
      console.error("Contract is out of date. Run npm run contracts:sync to update:", target);
      process.exitCode = 1;
    }
  } else {
    await writeFile(target, source, "utf8");
    console.log("Wrote", path.relative(root, target));
  }
}
