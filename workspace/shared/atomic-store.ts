import { createHash, randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import { decodeJson, record, shape, uuid, hexDigest, integer } from "./validation.ts";
import type { Parsed } from "./validation.ts";
const MAX_STATE = 32 * 1024 * 1024;
export const requestReceipt = shape({ id: uuid, digest: hexDigest, revision: integer(0) });
type DurableState = { revision: number; updatedAt: string; requests: Parsed<typeof requestReceipt>[] };
type Codec<S> = { create(now: string): S; check(input: unknown): S; migrate?(input: unknown): S };
function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value !== null && typeof value === "object") {
    return "{" + Object.entries(value).filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1)
      .map(([key, item]) => JSON.stringify(key) + ":" + canonical(item)).join(",") + "}";
  }
  return JSON.stringify(value);
}

export const digest = (data: unknown): string => createHash("sha256").update(canonical(data)).digest("hex");

async function stat(file: string) {
  try { return await lstat(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function safeDirectory(path: string) {
  const initial = await stat(path);
  if (!initial) await mkdir(path, { recursive: false }).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
  const result = await stat(path);
  if (!result?.isDirectory() || result.isSymbolicLink()) throw new Error("Unsafe plugin data directory");
}

export class AtomicStore<State extends DurableState> {
  readonly folder: string;
  readonly file: string;
  private state?: State;
  private queue = Promise.resolve();
  private closed = false;
  private readonly dataDirectory: string;
  private readonly signal: AbortSignal;

  private readonly codec: Codec<State>;

  constructor(dataDirectory: string, signal: AbortSignal, codec: Codec<State>) {
    this.codec = codec;
    this.dataDirectory = dataDirectory;
    this.signal = signal;
    this.folder = join(dataDirectory, "nexus");
    this.file = join(this.folder, "state.json");
  }

  private assertOpen() {
    this.signal.throwIfAborted();
    if (this.closed) throw new Error("Store closed");
  }

  private run<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(async () => {
      this.assertOpen();
      return operation();
    });
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  private async prepare() {
    await safeDirectory(this.dataDirectory);
    await safeDirectory(this.folder);
  }

  private async load(): Promise<State> {
    if (this.state) return this.state;
    await this.prepare();
    const details = await stat(this.file);
    if (!details) {
      const now = new Date().toISOString();
      return this.state = this.codec.create(now);
    }
    if (!details.isFile() || details.isSymbolicLink() || details.size > MAX_STATE) throw new Error("Unsafe plugin snapshot");
    const raw = decodeJson(await readFile(this.file, "utf8"), MAX_STATE);
    const header = record(raw);
    if (header.version === 1) return this.state = this.codec.check(raw);
    if (header.version !== 0 || !this.codec.migrate) throw new Error("Unsupported plugin snapshot version");
    const next = this.codec.check(this.codec.migrate(raw));
    const backup = join(this.folder, "state.v0." + digest(raw) + ".backup.json");
    this.assertOpen();
    try { await copyFile(this.file, backup, constants.COPYFILE_EXCL); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const info = await stat(backup);
      if (!info?.isFile() || info.isSymbolicLink() || info.size !== details.size ||
          digest(decodeJson(await readFile(backup, "utf8"), MAX_STATE)) !== digest(raw)) {
        throw new Error("Migration backup conflict");
      }
    }
    await this.save(next);
    return this.state = next;
  }

  private async save(next: State, operationSignal?: AbortSignal): Promise<void> {
    const json = JSON.stringify(next);
    if (Buffer.byteLength(json) > MAX_STATE) throw new Error("Plugin storage limit reached");
    await this.prepare();
    const details = await stat(this.file);
    if (details && (!details.isFile() || details.isSymbolicLink())) throw new Error("Unsafe plugin snapshot destination");
    const temp = join(this.folder, "state." + randomUUID() + ".tmp");
    const handle = await open(temp, "wx", 0o600);
    let promoted = false;
    try {
      try {
        await handle.writeFile(json, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      this.assertOpen();
      operationSignal?.throwIfAborted();
      await rename(temp, this.file);
      promoted = true;
    } finally {
      if (!promoted) {
        const info = await stat(temp);
        if (info?.isFile() && !info.isSymbolicLink()) await unlink(temp).catch(() => undefined);
      }
    }
  }

  read<T>(select: (state: Readonly<State>) => T): Promise<T> {
    return this.run(async () => structuredClone(select(await this.load())));
  }

  mutate(
    request: { id: string; hash: string; expected: number } | null,
    apply: (draft: State, now: string) => boolean,
    operationSignal?: AbortSignal,
  ): Promise<{ revision: number; changed: boolean; repeated: boolean }> {
    return this.run(async () => {
      const current = await this.load();
      operationSignal?.throwIfAborted();
      if (request) {
        const existing = current.requests.find(item => request.id === item.id);
        if (existing) {
          if (existing.digest !== request.hash) throw new Error("Request ID conflict");
          return { revision: current.revision, changed: false, repeated: true };
        }
        if (current.revision !== request.expected) throw new Error("Revision conflict. Refresh the current state before retrying.");
      }
      const next = structuredClone(current);
      const now = new Date().toISOString();
      const changed = apply(next, now);
      if (!changed && !request) return { revision: current.revision, changed: false, repeated: false };
      if (changed) {
        next.revision++;
        next.updatedAt = now;
      }
      if (request) {
        next.requests.push({ id: request.id, digest: request.hash, revision: next.revision });
        if (next.requests.length > 512) next.requests.shift();
      }
      const checked = this.codec.check(next);
      await this.save(checked, operationSignal);
      this.state = checked;
      return { revision: checked.revision, changed, repeated: false };
    });
  }

  async close() {
    this.closed = true;
    await this.queue;
  }
}

