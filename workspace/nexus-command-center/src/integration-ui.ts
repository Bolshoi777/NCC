import type { CenterSettings, Claim, Plan, Project, Task } from "../../shared/command-domain.ts";
import { currentPlan } from "../../shared/command-domain.ts";
import { MAX_IMPORT } from "../../shared/skill-domain.ts";
import type { Excerpt } from "../../shared/native-read.ts";
import { area, button, collapsible, compactId, download, el, field, form, line, muted, row, select, status } from "../../shared/dom.ts";
import type { Dialog } from "../../shared/dom.ts";
import type { Client } from "./forms.ts";
import { commit, emptyGoal, fieldsForGoal, modelPlanEditor, planPreview } from "./forms.ts";

type Model = CenterSettings["model"];
type Slot = CenterSettings["slot"];
type Models = { models: { provider: string; id: string; name: string }[];
  slots: { slot: NonNullable<Slot>; model: Model }[] };
type ModelChoice = { model: Model; slot: Slot };

export function modelControl(client: Client, dialog: Pick<Dialog, "signal" | "busy">, initial: ModelChoice) {
  const { t } = client;
  const encode = (config: ModelChoice) => config.slot ? "slot:" + config.slot : config.model ? JSON.stringify(config.model) : "";
  const old = encode(initial);
  const choice = select([["", t("none")], ...(old ? [[old, initial.slot ?? initial.model?.id ?? ""] as const] : [])], old);
  const hint = el("div");
  let loaded = false;
  const load = async () => {
    const models = await dialog.busy(() => client.ctx.call<Models>("models", {}));
    if (!models || dialog.signal.aborted) return;
    const value = choice.value;
    const slots = models.slots.filter(item => item.model && models.models.some(row =>
      row.provider === item.model?.provider && row.id === item.model?.id));
    const replacement = select([["", t("none")],
      ...slots.map(item => ["slot:" + item.slot, item.slot + " · " + item.model?.id] as const),
      ...models.models.map(({ name, id, provider }) => [JSON.stringify({ provider, id }), name + " · " + provider] as const),
    ], value);
    choice.replaceChildren(...replacement.options);
    choice.value = replacement.value;
    hint.replaceChildren(...(!models.models.length ? [muted(t("modelUnavailable"))] : []));
    loaded = true;
  };
  return { element: el("div", {}, row(field(t("model"), choice), button(t("models"), load)), hint), load,
    value: (): ModelChoice => {
      const current = choice.value;
      if (current.startsWith("slot:")) return { model: null, slot: current.slice(5) as Slot };
      return { model: current ? JSON.parse(current) as Model : null, slot: null };
    }, ready: () => loaded && Boolean(choice.value),
  };
}

function requestModel(client: Client, dialog: Dialog, feedback: HTMLElement) {
  const { t } = client;
  let active: string | null = null;
  function cancel() {
    if (!active) return;
    const id = active;
    active = null;
    void client.ctx.call("cancel-model", { id }).catch(() => undefined);
    if (!dialog.signal.aborted) feedback.replaceChildren(status(t("stopped")));
  }
  dialog.signal.addEventListener("abort", cancel, { once: true });
  return async <T>(operation: string, value: object): Promise<T | undefined> => {
    if (active || dialog.signal.aborted) return;
    const id = crypto.randomUUID();
    active = id;
    feedback.replaceChildren(row(status(t("waiting")), button(t("stop"), cancel)));
    try {
      const response = await client.ctx.call<T>(operation, { ...value, id });
      if (active !== id || dialog.signal.aborted) return;
      feedback.replaceChildren();
      return response;
    } catch (error) {
      if (active === id && !dialog.signal.aborted) { feedback.replaceChildren(); dialog.report(error); }
    } finally { if (active === id) active = null; }
  };
}

export function aiPlan(client: Client, dialog: Dialog, project?: Project) {
  const { t } = client;
  const expected = client.data().revision;
  const id = project?.id ?? crypto.randomUUID();
  const fields = fieldsForGoal(t, project ? currentPlan(project).goal : emptyGoal(), project?.skills ?? []);
  const instruction = area();
  const feedback = el("div");
  const model = modelControl(client, dialog, client.data().settings);
  const run = requestModel(client, dialog, feedback);
  const controls = form(t, dialog, t("propose"), async () => {
    if (!model.ready()) throw new Error(t("modelUnavailable"));
    const output = await run<{ plan: Plan; warnings: string[] }>("generate", { projectId: project?.id ?? null,
      goal: fields.read(), instructions: instruction.value, ...model.value() });
    if (!output) return;
    const draft: Project = project ?? { id, revision: 1, archived: false, runtime: [], skills: [], evidence: [], links: [],
      baselines: [], journal: [], history: [], exchange: [], agentTasks: [], boardAccess: [], completionApprovals: [] };
    const back = () => dialog.body.replaceChildren(controls);
    await planPreview(client, dialog, id, output.plan, t("aiPlan"), expected, { back, warnings: output.warnings,
      edit: () => modelPlanEditor(client, dialog, draft, output.plan, output.warnings, expected, back) });
  }, ...fields.elements, field(t("instructions"), instruction), model.element, muted(t("modelConsent")), feedback);
  dialog.body.replaceChildren(controls);
  void model.load();
}

export function aiEvidence(client: Client, dialog: Dialog, project: Project, task: Task, sessionId: string) {
  const { t } = client;
  const feedback = el("div");
  const model = modelControl(client, dialog, client.data().settings);
  const run = requestModel(client, dialog, feedback);
  const controls = form(t, dialog, t("propose"), async () => {
    if (!model.ready()) throw new Error(t("modelUnavailable"));
    const result = await run<{ projectId: string; expected: number; candidates: Claim[]; nextSteps: string[]; token: string }>("analyze",
      { projectId: project.id, taskId: task.id, sessionId, ...model.value() });
    if (!result) return;
    const { nextSteps, ...commitBody } = result;
    const keep = button(t("keepCandidates"), () => commit(client, dialog, "keep-analysis", commitBody, result.expected), "nx-primary");
    keep.disabled = result.candidates.length === 0;
    dialog.body.replaceChildren(...result.candidates.map(item => claimCard(client, task, item)),
      ...(nextSteps.length ? [el("h3", { text: t("next") }), el("ul", {}, ...nextSteps.map(value => el("li", { text: value })))] : []),
      row(keep, button(t("back"), () => dialog.body.replaceChildren(controls)), button(t("cancel"), () => dialog.close())));
  }, muted(task.title), model.element, muted(t("modelConsent")), feedback);
  dialog.body.replaceChildren(controls);
  void model.load();
}

type NativeRow = { id: string; title: string; kind: "teach" | "practice" | "graph"; description: string };
export function browse(client: Client, dialog: Dialog, forGraph: boolean, choose: (entry: NativeRow) => unknown) {
  const { t } = client;
  const query = line("", 300);
  const kind = select([["all", t("all")], ["teach", t("teach")], ["practice", t("practice")]]);
  const list = el("div", { className: "nx-form" });
  let offset = 0;
  let generation = 0;
  async function load() {
    const ticket = ++generation;
    list.replaceChildren(status(t("loading")));
    try {
      const result = await client.ctx.call<{ rows: NativeRow[]; total: number }>("native-list",
        { kind: forGraph ? "graph" : kind.value, query: query.value, offset });
      if (dialog.signal.aborted || ticket !== generation) return;
      const back = button(t("previous"), () => { offset -= 40; return load(); });
      const more = button(t("more"), () => { offset += 40; return load(); });
      back.disabled = offset === 0;
      more.disabled = offset + 40 >= result.total;
      list.replaceChildren(...result.rows.map(item => el("div", { className: "nx-subpanel" },
        row(button(item.title || item.id, () => choose(item)), muted(t(item.kind) + " · " + compactId(item.id))),
        forGraph ? muted(item.description) : null)), row(back, muted(String(result.total)), more));
    } catch (error) {
      if (dialog.signal.aborted || ticket !== generation) return;
      list.replaceChildren();
      dialog.report(error);
    }
  }
  const filters = el("form", { className: "nx-row" }, field(t("search"), query), forGraph ? null : field(t("native"), kind));
  const submit = button(t("search"), () => undefined);
  submit.type = "submit";
  filters.append(submit);
  filters.onsubmit = event => { event.preventDefault(); offset = 0; void load(); };
  kind.onchange = () => { offset = 0; void load(); };
  dialog.body.replaceChildren(filters, list);
  void load();
}

export async function inspect(client: Client, dialog: Dialog, id: string, select: (excerpt: Excerpt) => void, actions: HTMLElement[], editable: boolean) {
  const { t } = client;
  dialog.body.replaceChildren(status(t("loading")));
  try {
    const result = await client.ctx.call<{ id: string; title: string; excerpts: Excerpt[] } | null>("native-session", { id });
    if (dialog.signal.aborted) return;
    if (!result) { dialog.body.replaceChildren(status(t("missing"), true)); return; }
    const group = (teacher: boolean) => result.excerpts.filter(item => (item.type === "teacher-feedback") === teacher).map(item =>
      el("article", { className: "nx-subpanel" }, muted(t(item.type) + " · " + item.at), el("p", { className: "nx-preline", text: item.text }),
        editable ? row(button(t("addEvidence"), () => select(item))) : null));
    dialog.body.replaceChildren(muted(result.title), row(...actions), ...group(false), el("h3", { text: t("teacher-feedback") }), ...group(true));
  } catch (error) { if (!dialog.signal.aborted) dialog.report(error); }
}

export function claimCard(client: Client, task: Task, item: Claim, controls?: HTMLElement) {
  const { t } = client;
  const criteria = task.criteria.find(row => row.id === item.criterionId);
  const context = item.source.type === "teacher-feedback" || item.source.type === "graph-context";
  return el("article", { className: "nx-subpanel" },
    row(el("strong", { text: t(item.source.type) }), muted(t(item.decision)), muted(t(item.assurance)), muted(t(item.source.freshness))),
    el("p", { className: "nx-preline", text: item.fact }), criteria ? muted(t("criterion") + " · " + criteria.title) : null,
    context ? muted(t("learningContext")) : null,
    collapsible(t("source"), muted([item.observedAt, item.method, item.reviewer, item.source.sessionId, item.source.graphNodeId, item.source.ref].filter(Boolean).join(" · ")),
      ...[item.result, item.limitations, item.reason].filter(Boolean).map(value => el("p", { text: value }))), controls);
}

export function handoff(client: Client, dialog: Dialog, project: Project, task: Task) {
  const { t } = client;
  const goal = currentPlan(project).goal;
  const prompt = area([goal.goal, goal.language, task.title + " [" + task.id + "]", task.objective,
    ...task.steps.map(item => "• " + item), ...task.criteria.map(item => "• " + item.title)].filter(Boolean).join("\n"), 100000, false, 9);
  const feedback = el("div");
  dialog.body.replaceChildren(muted(t("handoff")), field(t("prepare"), prompt), row(button(t("copy"), async () => {
    try { await navigator.clipboard.writeText(prompt.value); if (!dialog.signal.aborted) feedback.replaceChildren(status(t("copied"))); }
    catch (error) { prompt.select(); dialog.report(error); }
  }), button(t("home"), () => { dialog.close(); client.ctx.app.openHome(); }), button(t("cancel"), () => dialog.close())), feedback);
}

function saveMarkdown(name: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: "text/markdown;charset=utf-8" }));
  const anchor = el("a");
  anchor.href = url; anchor.download = name; anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function exchange(client: Client, dialog: Dialog, project?: Project) {
  const { t } = client;
  const expected = client.data().revision;
  const file = el("input");
  file.type = "file"; file.accept = ".json,application/json"; file.required = true;
  const actions = project ? (["backup", "report", "task-evidence"] as const).map(mode =>
    button(t(mode === "task-evidence" ? "taskEvidence" : mode), async () => {
      const data = await dialog.busy(() => client.ctx.call("export", { id: project.id, mode }));
      if (data === undefined || dialog.signal.aborted) return;
      const name = "nexus-" + mode + "-" + compactId(project.id);
      if (typeof data === "string") saveMarkdown(name + ".md", data);
      else download(name + ".json", data);
    })) : [];
  const controls = form(t, dialog, t("preview"), async () => {
    const selected = file.files?.[0];
    if (!selected || selected.size > MAX_IMPORT) throw new Error("Choose a JSON file of at most 5 MiB");
    const json = new TextDecoder("utf-8", { fatal: true }).decode(await selected.arrayBuffer());
    if (dialog.signal.aborted) return;
    const arg = { projectId: project?.id ?? null, json, expected };
    const review = await dialog.busy(() => client.ctx.call<{ rows: { title: string; id: string; state: "added" | "updated" | "stale" | "conflict" | "duplicate" | "missing" }[]; token: string }>("preview-import", arg));
    if (!review) return;
    const apply = button(t("confirm"), () => commit(client, dialog, "commit-import", { ...arg, token: review.token }, expected), "nx-primary");
    apply.disabled = review.rows.some(item => item.state === "conflict" || item.state === "stale");
    dialog.body.replaceChildren(el("ul", { className: "cc-preview" }, ...review.rows.map(item => el("li", { text: t(item.state) + " · " + item.title + " · " + compactId(item.id) }))),
      row(apply, button(t("back"), () => dialog.body.replaceChildren(controls))));
  }, row(...actions), field(t("import"), file));
  dialog.body.replaceChildren(controls);
}

