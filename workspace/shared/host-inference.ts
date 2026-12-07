import type { PluginBackendContext } from "learnharness-plugin-api";
import { decodeJson } from "./validation.ts";

export class HostInference {
  private calls = new Map<string, AbortController>();
  private cancelled = new Map<string, number>();
  protected readonly context: PluginBackendContext;
  constructor(context: PluginBackendContext) { this.context = context; }

  async models() {
    try {
      const catalog = await this.context.inference.catalog();
      const available = new Set(catalog.providers.filter(p => p.keyPresent).map(p => p.id));
      return {
        models: catalog.models.filter(item => item.input.includes("text") && available.has(item.provider)).map(({ provider, id, name }) => ({ provider, id, name })),
        slots: (["strong", "cheap", "vision"] as const).map(slot => ({ slot, model: catalog.slots[slot]?.model ?? null })),
      };
    } catch { throw new Error("Model catalog is unavailable"); }
  }

  cancel(id: string) {
    this.calls.get(id)?.abort();
    const now = Date.now();
    for (const [key, until] of this.cancelled) if (until <= now) this.cancelled.delete(key);
    if (this.cancelled.size >= 512) {
      const old = this.cancelled.keys().next().value;
      if (old) this.cancelled.delete(old);
    }
    this.cancelled.set(id, now + 130_000);
    return null;
  }

  protected async complete(
    request: { id: string; model: { provider: string; id: string } | null; slot: "strong" | "cheap" | "vision" | null },
    config: { timeoutSeconds: number }, system: string, user: unknown,
    background?: AbortSignal,
  ): Promise<unknown> {
    if ((this.cancelled.get(request.id) ?? 0) > Date.now()) throw new Error("Model request cancelled");
    if (this.calls.has(request.id) || this.calls.size >= 2) throw new Error("A model request is already in progress");
    if (Boolean(request.model) === Boolean(request.slot)) throw new Error("Select an available model or a configured slot");
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(config.timeoutSeconds * 1000);
    const signal = AbortSignal.any([controller.signal, timeout, this.context.signal, ...(background ? [background] : [])]);
    this.calls.set(request.id, controller);
    const intercept = (abort: () => void) => {
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    };
    let onAbort: (() => void) | undefined;
    try {
      const operation = async () => {
        const catalog = await this.models();
        signal.throwIfAborted();
        const selected = request.model ?? catalog.slots.find(item => item.slot === request.slot)?.model;
        if (!selected || !catalog.models.some(item => item.provider === selected.provider && item.id === selected.id)) {
          throw new Error("Selected model or slot is unavailable");
        }
        let result: Awaited<ReturnType<PluginBackendContext["inference"]["complete"]>>;
        try {
          result = await this.context.inference.complete({
            model: selected, purpose: background ? "background" : "user", signal,
            context: { systemPrompt: system, messages: [{ role: "user", content: JSON.stringify(user), timestamp: Date.now() }] },
            options: { maxTokens: background ? 1200 : 6500, timeoutMs: config.timeoutSeconds * 1000, maxRetries: 0 },
          });
        } catch { throw new Error("Host inference failed"); }
        signal.throwIfAborted();
        if (result.stopReason !== "stop") throw new Error("Model response was interrupted, incomplete or unavailable");
        return decodeJson(result.content.filter(part => part.type === "text").map(part => part.text).join("").trim(), 128 * 1024);
      };
      return await Promise.race([operation(), new Promise<never>((_, rejectPromise) => {
        onAbort = () => rejectPromise(new Error(timeout.aborted ? "Model request timed out" : "Model request cancelled"));
        intercept(onAbort);
      })]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
      if (this.calls.get(request.id) === controller) this.calls.delete(request.id);
    }
  }

}
