import { crc32, deflateRawSync } from "node:zlib";
import { randomUUID, createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";

export async function buildPlugin(project, build, zipOutput) {
const id = resolve(project).split(sep).at(-1);
const root = resolve(project, "../..");
const output = join(project, "dist");
const entries = ["main.js", "backend.cjs", "styles.css", "manifest.json"];

async function inspect(file) {
  try { return await lstat(file); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

async function safeDist() {
  const stat = await inspect(output);
  if (!stat) return;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe dist directory");
  for (const name of await readdir(output)) {
    const item = await lstat(join(output, name));
    if (!entries.includes(name) || !item.isFile() || item.isSymbolicLink()) throw new Error("Unsafe or unexpected dist entry: " + name);
  }
}

async function replace(path, contents) {
  const old = await inspect(path);
  if (old && (!old.isFile() || old.isSymbolicLink())) throw new Error("Unsafe output: " + path);
  const temporary = path + "." + randomUUID() + ".tmp";
  await writeFile(temporary, contents, { flag: "wx" });
  try { await rename(temporary, path); }
  catch (error) { await unlink(temporary); throw error; }
}

function zip(files) {
  const parts = [];
  const directory = [];
  let offset = 0;
  for (const [file, contents] of files) {
    const name = Buffer.from(file);
    const packed = deflateRawSync(contents);
    const checksum = crc32(contents);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(33, 12); // 1980-01-01, stable across builds.
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(contents.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4, 28);
    central.writeUInt32LE(offset, 42);
    parts.push(local, name, packed);
    directory.push(central, name);
    offset += local.length + name.length + packed.length;
  }
  const index = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, index, end]);
}

await safeDist();
const common = { absWorkingDir: project, bundle: true, write: false, metafile: true, target: "es2023", legalComments: "none" };
const [frontend, backend, css, manifest] = await Promise.all([
  build({ ...common, entryPoints: ["src/main.ts"], outfile: join(output, "main.js"), format: "esm", platform: "browser" }),
  build({ ...common, entryPoints: ["src/backend.ts"], outfile: join(output, "backend.cjs"), format: "cjs", platform: "node" }),
  readFile(join(project, "src", "styles.css")),
  readFile(join(project, "manifest.json")),
]);
for (const result of [frontend, backend]) {
  for (const input of Object.keys(result.metafile.inputs)) {
    const location = relative(root, resolve(project, input)).split(sep).join("/");
    const shared = location.startsWith("workspace/shared/");
    const ownSource = location.startsWith("workspace/" + id + "/src/");
    if ((!shared && !ownSource) || !location.endsWith(".ts")) throw new Error("Unexpected runtime dependency: " + input);
  }
  for (const file of Object.values(result.metafile.outputs)) {
    if (file.imports.some(item => !item.external || !item.path.startsWith("node:"))) throw new Error("Package must run without installed dependencies");
  }
}
const meta = JSON.parse(manifest.toString("utf8"));
if (meta.id !== id || meta.minAppVersion !== "0.8.0" || meta.apiVersion !== 1 ||
    meta.main !== entries[0] || meta.backend !== entries[1] || meta.styles !== entries[2]) throw new Error("Manifest contract mismatch");
const files = new Map([
  [entries[0], Buffer.from(frontend.outputFiles[0].contents)], [entries[1], Buffer.from(backend.outputFiles[0].contents)],
  [entries[2], css], [entries[3], manifest],
]);
await mkdir(output, { recursive: false }).catch(error => { if (error.code !== "EEXIST") throw error; });
await safeDist();
for (const [name, data] of files) await replace(join(output, name), data);
console.log("Built " + id + "/dist (" + files.size + " files)");
if (zipOutput) {
  const data = zip(new Map([...files].map(([name, value]) => [id + "/dist/" + name, value])));
  await replace(join(root, id + ".zip"), data);
  console.log(id + ".zip · " + data.byteLength + " bytes · SHA-256 " + createHash("sha256").update(data).digest("hex"));
}

}
