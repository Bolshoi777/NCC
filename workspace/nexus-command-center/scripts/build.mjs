import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { buildPlugin } from "../../shared/build-plugin.mjs";

await buildPlugin(fileURLToPath(new URL("../", import.meta.url)), build, process.argv.includes("--zip"));
