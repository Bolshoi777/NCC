import type { PluginFrontendContext } from "learnharness-plugin-api";
import { approvedPlan, assessProject, currentPlan, states, taskIndex } from "../../shared/command-domain.ts";
import type { CenterSettings, Claim, Due, Goal, Plan, Project, SkillLink, Task } from "../../shared/command-domain.ts";
import { area, button, check, collapsible, el, field, form, line, lines, muted, number, row, select, skillName } from "../../shared/dom.ts";
import type { Choice, Dialog } from "../../shared/dom.ts";
import type { T } from "./i18n.ts";

export type Snapshot = { settings: CenterSettings; revision: number; activeId: string | null; project: Project | null;
  projects: { id: string; title: string; archived: boolean; progress: { done: number; total: number } }[] };
export type Client = {
  ctx: PluginFrontendContext; signal: AbortSignal; t: T; data(): Snapshot;
  write(operation: string, value: unknown, expected: number): Promise<void>; selectTask(taskId: string): void;
};
type Preview = { next: Plan; diff: ReturnType<typeof import("../../shared/command-domain.ts").planDiff>; token: string };

export const emptyGoal = (): Goal => ({ title: "", goal: "", outcome: "", constraints: "", language: "", horizon: "",
  resources: [], deadline: null, skills: [], tags: [] });

function minuteInZone(epoch: number, zone: string) {
  const formatter = new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const result = Object.fromEntries(formatter.formatToParts(epoch).map(item => [item.type, item.value]));
  return result.year + "-" + result.month + "-" + result.day + "T" + result.hour + ":" + result.minute;
}

function zonedDate(value: string, zone: string): string {
  const tentative = Date.parse(value + "Z");
  if (!Number.isFinite(tentative)) throw new Error("Invalid deadline");
  // Each side of a daylight-saving transition can have a different offset.
  const day = 86400000;
  const alternatives = [-day, 0, day].map(offset => tentative + offset).map(reference => {
    const localAsUtc = Date.parse(minuteInZone(reference, zone) + "Z");
    return tentative - (localAsUtc - reference);
  }).filter(epoch => minuteInZone(epoch, zone) === value);
  if (!alternatives.length) throw new Error("This local time does not exist in the chosen zone");
  return new Date(Math.min(...alternatives)).toISOString();
}

export function formatDue(value: Due, t: T) {
  const locale = t("due") === "Срок" ? "ru" : "en";
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone: value.zone }).format(new Date(value.at)) + " · " + value.zone;
}

function deadlineField(t: T, due: Due | null) {
  const timezone = line(due?.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone, 100);
  const local = el("input");
  local.type = "datetime-local";
  const initial = due ? minuteInZone(Date.parse(due.at), due.zone) : "";
  local.value = initial;
  return { element: row(field(t("due"), local), field(t("zone"), timezone)), value: (): Due | null => {
    const zone = timezone.value.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!local.value) return null;
    if (due && local.value === initial && zone === due.zone) return due;
    return { at: zonedDate(local.value, zone), zone };
  } };
}

function selection(t: T, label: string, choices: Choice[], initial: string[]) {
  const boxes = choices.map(([id, title]) => ({ id, title, checked: check(initial.includes(id)) }));
  const items = el("div", { className: "nx-scroll-list" }, ...boxes.map(item => field(item.title, item.checked)));
  return { element: choices.length ? collapsible(label + " · " + initial.length, items) : muted(label + " · " + t("none")),
    value: () => boxes.filter(item => item.checked.checked).map(item => item.id) };
}

function skillChoices(skills: SkillLink[], t: T): Choice[] {
  return skills.map(item => [item.id, skillName(item) + " · " + t(item.projection ? item.projection.status === "archived" ? "archived" : "current" : "unlinked")]);
}
export function fieldsForGoal(t: T, value: Goal, skills: SkillLink[]) {
  const title = line(value.title, 500, true);
  const goal = area(value.goal, 4000, true);
  const outcome = area(value.outcome);
  const constraints = area(value.constraints);
  const language = line(value.language, 100);
  const horizon = line(value.horizon, 4000);
  const sources = area(value.resources.join("\n"), 25050);
  const tags = area(value.tags.join("\n"));
  const due = deadlineField(t, value.deadline);
  const refs = selection(t, t("skills"), skillChoices(skills, t), value.skills);
  return {
    elements: [field(t("title"), title), field(t("goal"), goal), field(t("outcome"), outcome), field(t("constraints"), constraints),
      row(field(t("language"), language), field(t("horizon"), horizon)), due.element, field(t("resources"), sources), field(t("tags"), tags), refs.element],
    read: (): Goal => ({ title: title.value.trim(), goal: goal.value.trim(), outcome: outcome.value.trim(), constraints: constraints.value.trim(),
      language: language.value.trim(), horizon: horizon.value.trim(), resources: lines(sources), deadline: due.value(),
      tags: lines(tags), skills: refs.value() }),
  };
}

function display(value: unknown, t: T) {
  if (value === null) return t("none");
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2);
}

export async function planPreview(client: Client, dialog: Dialog, projectId: string, plan: Plan, reason: string, expected: number,
  options: { back(): void; after?: () => void; warnings?: string[]; edit?: () => void }) {
  const t = client.t;
  const response = await dialog.busy(() => client.ctx.call<Preview>("preview-plan", { projectId, plan, reason, expected }));
  if (!response) return;
  const { diff, token, next } = response;
  const changedGoal = JSON.stringify(diff.beforeGoal) !== JSON.stringify(diff.afterGoal);
  const comparison = (label: string, before: unknown, after: unknown, open = false) => {
    const item = collapsible(label, el("div", { className: "cc-diff" },
      el("section", {}, el("strong", { text: t("before") }), el("pre", { text: display(before, t) })),
      el("section", {}, el("strong", { text: t("after") }), el("pre", { text: display(after, t) }))));
    item.open = open;
    return item;
  };
  const submit = button(t("confirm"), async () => {
    const saved = await dialog.busy(async () => {
      await client.write("commit-plan", { projectId, expected, plan: next, reason, token }, expected);
      return true;
    });
    if (saved) { options.after?.(); dialog.close(); }
  }, "nx-primary");
  submit.disabled = !changedGoal && !diff.rows.length;
  dialog.body.replaceChildren(el("h3", { text: t("preview") }), muted(reason),
    muted(t("mandatory") + " · " + diff.demands.before + " → " + diff.demands.after),
    ...(options.warnings?.length ? [el("ul", {}, ...options.warnings.map(value => el("li", { text: value })))] : []),
    ...(changedGoal ? [comparison(t("goal"), diff.beforeGoal, diff.afterGoal, true)] : []),
    el("div", { className: "cc-preview" }, ...diff.rows.map(item => comparison(t(item.kind) + " · " + item.label, item.before, item.after, diff.rows.length < 4))),
    ...(submit.disabled ? [muted(t("noChanges"))] : []),
    row(submit, ...(options.edit ? [button(t("editDraft"), options.edit)] : []), button(t("back"), options.back), button(t("cancel"), () => dialog.close())));
  submit.focus();
}

export function goalEditor(client: Client, dialog: Dialog, project?: Project) {
  const { t } = client;
  const expected = client.data().revision;
  const id = project?.id ?? crypto.randomUUID();
  const prior = project ? approvedPlan(project) : { goal: emptyGoal(), tasks: [] };
  const fields = fieldsForGoal(t, prior.goal, project?.skills ?? []);
  const reason = line(project ? "" : t("newProject"), 500, true);
  const controls = form(t, dialog, t("preview"), () => planPreview(client, dialog, id, { ...prior, goal: fields.read() }, reason.value.trim(), expected,
    { back: () => dialog.body.replaceChildren(controls) }), ...fields.elements, field(t("reason"), reason));
  dialog.body.replaceChildren(controls);
}

const blankTask = (): Task => ({ id: crypto.randomUUID(), title: "", objective: "", description: "", kind: "task",
  mandatory: true, parentId: null, dependencies: [], priority: 0, effort: null, due: null,
  steps: [], criteria: [], resources: [], skills: [], tags: [] });
type DraftEditor = { plan: Plan; done(plan: Plan): void; back(): void };
export function taskEditor(client: Client, dialog: Dialog, project: Project, existing?: Task, draft?: DraftEditor) {
  const { t } = client;
  const expected = client.data().revision;
  const current = draft?.plan ?? approvedPlan(project);
  const initial = existing ?? blankTask();
  const title = line(initial.title, 500, true);
  const objective = area(initial.objective, 4000, true);
  const description = area(initial.description);
  const kind = select([["task", t("task")], ["milestone", t("milestone")]], initial.kind);
  const mandatory = check(initial.mandatory);
  const priority = number(initial.priority, -1000, 1000);
  const effort = el("input");
  effort.type = "number"; effort.min = "1"; effort.max = "200000"; effort.value = initial.effort?.toString() ?? "";
  const due = deadlineField(t, initial.due);
  const steps = area(initial.steps.join("\n"), 50100);
  const resources = area(initial.resources.join("\n"), 25050);
  const tags = area(initial.tags.join("\n"));
  const reason = line(existing ? t("editTask") : t("newTask"), 500, true);
  const parents: Choice[] = current.tasks.filter(item => item.id !== initial.id).map(item => [item.id, skillName(item)]);
  const parent = select([["", t("none")], ...parents], initial.parentId ?? "");
  const executable = taskIndex(current.tasks).executable;
  const deps = selection(t, t("dependencies"), parents.filter(([id]) => executable.has(id)), initial.dependencies);
  const refs = selection(t, t("skills"), skillChoices(project.skills, t), initial.skills);
  const rows = new Map<HTMLElement, () => Task["criteria"][number]>();
  const entries = el("div", { className: "nx-form" });
  function add(value?: Task["criteria"][number]) {
    const id = value?.id ?? crypto.randomUUID();
    const label = line(value?.title, 500, true);
    const method = area(value?.method ?? client.data().settings.defaultMethod);
    const oracle = area(value?.oracle);
    const skillCriterion = line(value?.skillCriterionId ?? "", 36);
    const required = check(value?.required ?? true);
    const block = el("div", { className: "nx-subpanel" }, field(t("criterion"), label), field(t("method"), method),
      field(t("oracle"), oracle), field(t("skillCriterion"), skillCriterion), field(t("required"), required));
    block.append(row(button(t("remove"), () => { block.remove(); rows.delete(block); })));
    rows.set(block, () => ({ id, title: label.value.trim(), required: required.checked, method: method.value.trim(), oracle: oracle.value.trim(), skillCriterionId: skillCriterion.value.trim() || null }));
    entries.append(block);
  }
  initial.criteria.forEach(add);
  if (!existing) {
    const config = client.data().settings;
    for (const title of config.defaultCriteria) add({ id: crypto.randomUUID(), title, required: true,
      method: config.defaultMethod, oracle: "", skillCriterionId: null });
    if (!config.defaultCriteria.length) add();
  }
  const section = el("fieldset", {}, el("legend", { text: t("criteria") }), entries, row(button(t("addCriterion"), () => add())));
  const options = el("div", { className: "nx-form" }, field(t("mandatory"), mandatory), deps.element, section);
  function toggle() {
    options.hidden = kind.value === "milestone";
    for (const control of options.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input,textarea")) control.disabled = options.hidden;
  }
  kind.onchange = toggle;
  toggle();
  const controls = form(t, dialog, t(draft ? "save" : "preview"), async () => {
    const isMilestone = kind.value === "milestone";
    const item: Task = { id: initial.id, title: title.value.trim(), objective: objective.value.trim(), description: description.value.trim(),
      kind: isMilestone ? "milestone" : "task", mandatory: !isMilestone && mandatory.checked, parentId: parent.value || null,
      dependencies: isMilestone ? [] : deps.value(), priority: Number(priority.value), effort: effort.value ? Number(effort.value) : null,
      due: due.value(), steps: lines(steps), criteria: isMilestone ? [] : [...rows.values()].map(read => read()),
      resources: lines(resources), skills: refs.value(), tags: lines(tags) };
    const plan = { ...current, tasks: current.tasks.some(previous => previous.id === item.id)
      ? current.tasks.map(itemBefore => itemBefore.id === item.id ? item : itemBefore) : [...current.tasks, item] };
    if (draft) { draft.done(plan); return; }
    await planPreview(client, dialog, project.id, plan, reason.value.trim(), expected, { back: () => dialog.body.replaceChildren(controls), after: () => client.selectTask(item.id) });
  }, field(t("title"), title), field(t("objective"), objective), field(t("description"), description),
  row(field(t("task"), kind), field(t("parent"), parent)), row(field(t("priority"), priority), field(t("effort"), effort)), due.element,
  field(t("steps"), steps), field(t("resources"), resources), field(t("tags"), tags), refs.element, options,
  ...(draft ? [row(button(t("back"), draft.back))] : [field(t("reason"), reason)]));
  const canRemove = existing && current.tasks.some(item => item.id === existing.id) &&
    (Boolean(draft) || project.runtime.some(item => item.taskId === initial.id && item.status === "archived"));
  if (canRemove) controls.append(row(button(t("remove") + " · " + t("task"), async () => {
    const plan = { ...current, tasks: current.tasks.filter(item => item.id !== initial.id).map(item => ({ ...item,
      parentId: item.parentId === initial.id ? initial.parentId : item.parentId,
      dependencies: item.dependencies.filter(id => id !== initial.id) })) };
    if (draft) { draft.done(plan); return; }
    await planPreview(client, dialog, project.id, plan, reason.value.trim(), expected, { back: () => dialog.body.replaceChildren(controls) });
  })));
  dialog.body.replaceChildren(controls);
}

export function modelPlanEditor(client: Client, dialog: Dialog, project: Project, candidate: Plan, warnings: string[], expected: number, back: () => void) {
  const t = client.t;
  const fields = fieldsForGoal(t, candidate.goal, project.skills);
  const reason = line(t("aiPlan"), 500, true);
  const list = el("div", { className: "nx-scroll-list" });
  const reopen = (next: Plan) => modelPlanEditor(client, dialog, project, next, warnings, expected, back);
  for (const task of candidate.tasks) list.append(row(button(skillName(task), () => taskEditor(client, dialog, project, task,
    { plan: { ...candidate, goal: fields.read() }, done: reopen, back: () => dialog.body.replaceChildren(controls) }))));
  const controls = form(t, dialog, t("preview"), () => planPreview(client, dialog, project.id, { ...candidate, goal: fields.read() },
    reason.value.trim(), expected, { back: () => dialog.body.replaceChildren(controls), warnings }), ...fields.elements,
  field(t("reason"), reason), list, row(button(t("newTask"), () => taskEditor(client, dialog, project, undefined,
    { plan: { ...candidate, goal: fields.read() }, done: reopen, back: () => dialog.body.replaceChildren(controls) })), button(t("back"), back)));
  dialog.body.replaceChildren(controls);
}

export async function commit(client: Client, dialog: Dialog, operation: string, value: unknown, revision: number) {
  const saved = await dialog.busy(async () => { await client.write(operation, value, revision); return true; });
  if (saved) dialog.close();
}

export function moveEditor(client: Client, dialog: Dialog, project: Project, task: Task) {
  const { t } = client;
  const expected = client.data().revision;
  const assessed = assessProject(project).tasks.get(task.id)!;
  const taskRef = { projectId: project.id, taskId: task.id };
  if (assessed.runnable) {
    const choice = select(states.map(status => [status, t(status)]), assessed.status);
    dialog.body.replaceChildren(form(t, dialog, t("save"), () => commit(client, dialog, "move-manual",
      { ...taskRef, status: choice.value }, expected), field(t("status"), choice)));
    return;
  }
  const status = assessed.status === "archived" ? "backlog" : "archived";
  const choice = select([[status, t(status)]], status);
  const reason = area("", 4000, status === "archived");
  const confirmation = check(false);
  confirmation.required = status === "archived";
  dialog.body.replaceChildren(form(t, dialog, t("save"), () => commit(client, dialog, "move",
    { ...taskRef, status, reason: reason.value.trim(), confirmed: confirmation.checked }, expected),
    field(t("status"), choice), field(t("reason"), reason), field(t("confirmed"), confirmation)));
}

export function claimEditor(client: Client, dialog: Dialog, project: Project, task: Task, previous?: Claim, prefill?: Pick<Claim, "source" | "fact" | "observedAt" | "criterionId">) {
  const { t } = client;
  const expected = client.data().revision;
  const rowState = project.runtime.find(item => item.taskId === task.id)!;
  const source = prefill?.source ?? previous?.source;
  const native = source && (source.sessionId || source.graphNodeId) ? source : null;
  const type = select(["observation", "external-artifact", "self-report"].map(type => [type, t(type as "observation")]), source?.type ?? "observation");
  const reference = line(source?.ref, 1000);
  const criterion = select([["", t("none")], ...task.criteria.map(item => [item.id, item.title] as const)], prefill?.criterionId ?? previous?.criterionId ?? "");
  const fact = area(prefill?.fact ?? previous?.fact, 2000, true);
  const method = line(previous?.method ?? (native ? "native-record" : client.data().settings.defaultMethod.slice(0, 500)), 500, true);
  const reviewer = line(previous?.reviewer);
  const limitations = area(previous?.limitations);
  const observed = line(previous?.observedAt ?? prefill?.observedAt ?? new Date().toISOString(), 40, true);
  const assuranceTypes = ["unknown", "user-confirmed", "independently-verified", "self-reported", "ai-suggested"] as const;
  const assurance = select(assuranceTypes.map(value => [value, t(value)]), previous?.assurance ?? "user-confirmed");
  const decisions = previous ? ["candidate", "accepted", "rejected", "revoked"] as const : ["candidate", "accepted"] as const;
  const decision = select(decisions.map(value => [value, t(value)]), previous?.decision ?? "candidate");
  const reason = area(previous?.reason);
  const result = area(previous?.result);
  const id = previous?.id ?? crypto.randomUUID();
  dialog.body.replaceChildren(form(t, dialog, t("save"), () => commit(client, dialog, "evidence", {
    projectId: project.id, claim: {
      id, taskId: task.id, criterionId: criterion.value || null, observedAt: observed.value.trim(), fact: fact.value.trim(),
      method: method.value.trim(), reviewer: reviewer.value.trim(), limitations: limitations.value.trim(), result: result.value.trim(),
      assurance: assurance.value, decision: decision.value, reason: reason.value.trim(), assessmentRevision: rowState.assessmentRevision,
      source: native ?? { type: type.value, ref: reference.value.trim(), sessionId: null, graphNodeId: null, fingerprint: null, freshness: "current" },
    },
  }, expected), ...(native ? [muted([t(native.type), native.sessionId, native.graphNodeId, native.ref].filter(Boolean).join(" · "))] : [field(t("source"), type), field(t("sourceRef"), reference)]),
  field(t("criterion"), criterion), field(t("fact"), fact), row(field(t("observed"), observed), field(t("method"), method)),
  row(field(t("assurance"), assurance), field(t("decision"), decision)), field(t("reviewer"), reviewer),
  field(t("result"), result), field(t("limitations"), limitations), field(t("reason"), reason)));
}

export function journalEditor(client: Client, dialog: Dialog, project: Project, task: Task) {
  const { t } = client;
  const expected = client.data().revision;
  const type = select([["note", t("note")], ["error", t("error")], ["correction", t("correction")]]);
  const detail = area("", 4000, true);
  const link = select([["", t("none")], ...project.journal.filter(item => item.taskId === task.id && item.type === "error")
    .map(item => [item.id, item.detail.slice(0, 100)] as const)]);
  const target = field(t("relates"), link);
  const toggle = () => { target.hidden = type.value !== "correction"; link.required = !target.hidden; };
  type.onchange = toggle;
  toggle();
  const id = crypto.randomUUID();
  dialog.body.replaceChildren(form(t, dialog, t("save"), () => commit(client, dialog, "journal", {
    projectId: project.id, entry: { id, taskId: task.id, at: new Date().toISOString(), type: type.value,
      relatesTo: type.value === "correction" ? link.value : null, detail: detail.value.trim() },
  }, expected), field(t("journal"), type), target, field(t("description"), detail)));
}

