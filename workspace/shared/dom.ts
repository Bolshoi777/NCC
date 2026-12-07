import type { PluginFrontendContext } from "learnharness-plugin-api";
type Translate = (key: "failure" | "saving" | "cancel") => string;

type Child = Node | string | null | undefined;
export const el = <K extends keyof HTMLElementTagNameMap>(tag: K, options: { className?: string; text?: string } = {}, ...children: Child[]): HTMLElementTagNameMap[K] => {
  const item = document.createElement(tag);
  if (options.className) item.className = options.className;
  if (options.text !== undefined) item.textContent = options.text;
  for (const child of children) if (child != null) item.append(child);
  return item;
};

export function button(label: string, action: () => unknown, style?: string) {
  const item = el("button", { text: label, className: style });
  item.type = "button";
  item.onclick = () => { void action(); };
  return item;
}

export const row = (...children: Child[]) => el("div", { className: "nx-row" }, ...children);
export const muted = (text: string) => el("p", { className: "nx-muted", text });
export const heading = (text: string) => el("h3", { text });
export const outline = (title: string, ...children: Child[]) => el("section", { className: "nx-section" }, heading(title), ...children);

export function field<T extends HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(label: string, control: T) {
  return el("label", { className: control instanceof HTMLInputElement && control.type === "checkbox" ? "nx-check" : "nx-field" },
    el("span", { text: label }), control);
}
export function line(value = "", max = 500, required = false) {
  const item = el("input");
  item.type = "text";
  item.maxLength = max;
  item.required = required;
  item.value = value;
  return item;
}
export function number(value: number, min: number, max: number) {
  const item = el("input");
  item.type = "number";
  item.value = String(value);
  item.min = String(min);
  item.max = String(max);
  item.required = true;
  return item;
}
export function check(value: boolean) {
  const item = el("input");
  item.type = "checkbox";
  item.checked = value;
  return item;
}
export function area(value = "", max = 4000, required = false, rows = 3) {
  const item = el("textarea");
  item.rows = rows;
  item.maxLength = max;
  item.required = required;
  item.value = value;
  return item;
}
export type Choice = readonly [id: string, label: string];
export function select(items: readonly Choice[], value = "") {
  const item = el("select");
  for (const [id, label] of items) {
    const option = el("option", { text: label });
    option.value = id;
    item.append(option);
  }
  if ([...item.options].some(option => option.value === value)) item.value = value;
  return item;
}
export const lines = (item: HTMLInputElement | HTMLTextAreaElement) => item.value.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
export const rubricOptions = (items: string[]): Choice[] => items.map((value, index) => [String(index), value]);
export const compactId = (id: string) => id.slice(0, 8);
export const skillName = (item: { title: string; id: string }) => item.title + " · " + compactId(item.id);

export function status(message: string, error = false) {
  const item = el("p", { className: error ? "nx-error" : "nx-status", text: message });
  item.setAttribute("role", error ? "alert" : "status");
  return item;
}
export function showError(error: unknown, t: Translate) {
  const detail = error instanceof Error ? error.message : "";
  return [t("failure"), detail.slice(0, 600)].filter(Boolean).join(" ");
}

export type Dialog = {
  body: HTMLDivElement; signal: AbortSignal; close(): void; report(error: unknown): void;
  busy<T>(action: () => Promise<T>): Promise<T | undefined>;
};
export function openDialog(ctx: PluginFrontendContext, mount: AbortSignal, t: Translate, title: string, fill: (dialog: Dialog) => void, className = "") {
  const body = el("div", { className: ["nexus nx-dialog", className].filter(Boolean).join(" ") });
  const errors = el("div", { className: "nx-dialog-status" });
  const content = el("div", { className: "nx-dialog-content" });
  body.append(el("h2", { text: title }), errors, content);
  const local = new AbortController();
  const signal = AbortSignal.any([mount, local.signal]);
  const handle = ctx.ui.openDialog({ title,
    content: (container, contentSignal) => {
      container.append(body);
      const stop = () => local.abort();
      if (contentSignal.aborted) stop();
      else contentSignal.addEventListener("abort", stop, { once: true });
      return () => { local.abort(); body.remove(); };
    }, onClose: () => local.abort(),
  }, { signal: mount });
  let working = false;
  const dialog: Dialog = {
    body: content, signal,
    close() { local.abort(); handle.dispose(); },
    report(error) { if (!signal.aborted) errors.replaceChildren(status(showError(error, t), true)); },
    async busy(action) {
      if (working || signal.aborted) return;
      errors.replaceChildren(status(t("saving")));
      working = true;
      try {
        const result = await action();
        if (signal.aborted) return;
        errors.replaceChildren();
        return result;
      } catch (error) { dialog.report(error); }
      finally { working = false; }
    },
  };
  if (!signal.aborted) fill(dialog);
  return dialog;
}

export function form(t: Translate, dialog: Dialog, submitLabel: string, onSave: () => void | Promise<void>, ...fields: HTMLElement[]) {
  const node = el("form", { className: "nx-form" }, ...fields);
  const save = button(submitLabel, () => undefined, "nx-primary");
  save.type = "submit";
  node.append(row(save, button(t("cancel"), () => dialog.close())));
  node.onsubmit = event => {
    event.preventDefault();
    void Promise.resolve().then(onSave).catch(dialog.report);
  };
  return node;
}

export function collapsible(label: string, ...children: HTMLElement[]) {
  return el("details", {}, el("summary", { text: label }), ...children);
}
export function download(name: string, data: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json;charset=utf-8" }));
  const anchor = el("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

