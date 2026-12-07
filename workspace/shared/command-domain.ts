import { array, bool, hexDigest, integer, nullable, oneOf, reject, shape, text, timestamp, unique, uuid } from "./validation.ts";
import type { Parsed } from "./validation.ts";
import { assurance, equivalent, exchangeReceipt, MAX_TREES, model, note, opaque, rev, short, source, tags } from "./skill-domain.ts";
import { projectionRecord } from "./exchange.ts";

export const MAX_TASKS = 5000;
export const MAX_PROJECTS = MAX_TREES;
export const states = ["backlog", "ready", "in_progress", "blocked", "review", "done", "waived", "archived"] as const;
export const taskStatus = oneOf(...states);
const zone = (value: unknown, path = "$") => {
  const name = text(100)(value, path);
  try { new Intl.DateTimeFormat("en", { timeZone: name }); } catch { reject(path, "invalid time zone"); }
  return name;
};
export const deadline = shape({ at: timestamp, zone });
export const criterion = shape({ id: uuid, title: short, required: bool, method: note, oracle: note, skillCriterionId: nullable(uuid) });
export const projectGoal = shape({
  title: short, goal: text(4000), outcome: note, constraints: note, language: text(100, 0), horizon: note,
  resources: array(short, 50), deadline: nullable(deadline), skills: array(uuid, 1000), tags,
});
export const task = shape({
  id: uuid, title: short, objective: text(4000), description: note, kind: oneOf("task", "milestone"),
  mandatory: bool, parentId: nullable(uuid), dependencies: array(uuid, 500), priority: integer(-1000, 1000),
  effort: nullable(integer(1, 200000)), due: nullable(deadline), steps: array(short, 100),
  criteria: array(criterion, 100), resources: array(short, 50), skills: array(uuid, 100), tags,
});
export const plan = shape({ goal: projectGoal, tasks: array(task, MAX_TASKS) });
const baseline = shape({ revision: rev, at: timestamp, reason: short, plan });
const runtime = shape({ taskId: uuid, status: taskStatus, reason: note, assessmentRevision: rev, changedAt: timestamp, steps: array(integer(0, 99), 100),
  labels: (input, path) => input === undefined ? [] : tags(input, path),
  manualStatus: (input, path) => input === undefined ? false : bool(input, path),
});
export const evidence = shape({
  id: uuid, taskId: uuid, criterionId: nullable(uuid), source, observedAt: timestamp, fact: text(2000), method: short,
  reviewer: text(500, 0), limitations: note, result: note, reason: note, assurance, assessmentRevision: rev,
  decision: oneOf("candidate", "accepted", "rejected", "revoked"),
});
const link = shape({ taskId: uuid, sessionId: opaque, title: text(500, 0), status: oneOf("current", "missing") });
export const journalEntry = shape({
  id: uuid, taskId: uuid, at: timestamp, type: oneOf("note", "error", "correction"), relatesTo: nullable(uuid), detail: text(4000),
});
export const skillLink = shape({ id: uuid, title: short, sourceProjectId: nullable(uuid), projection: nullable(projectionRecord), sourceRevision: nullable(integer(0)) });
const event = shape({
  at: timestamp, kind: oneOf("plan", "transition", "evidence", "native", "journal", "exchange", "steps", "project", "board-access", "board-agent"),
  taskId: nullable(uuid), reason: note, details: array(text(4000), 5000),
});
const access = shape({ sessionId: opaque, title: short, at: timestamp });
const approval = shape({ taskId: uuid, sessionId: opaque, at: timestamp, fingerprint: hexDigest });
function storedList<T>(parse: (value: unknown, path?: string) => T, max: number) {
  const many = array(parse, max);
  return (value: unknown, path?: string) => value === undefined ? [] as T[] : many(value, path);
}
export const centerSettings = shape({
  language: oneOf("auto", "en", "ru"), model: nullable(model), slot: nullable(oneOf("strong", "cheap", "vision")),
  maxCandidates: integer(1, 25), timeoutSeconds: integer(5, 120), autoCandidates: bool, defaultMethod: note,
  defaultCriteria: (input, path) => input === undefined ? [] : array(short, 30)(input, path),
});
const project = shape({
  id: uuid, revision: rev, archived: bool, baselines: array(baseline, 500, 1),
  runtime: array(runtime, 10000), evidence: array(evidence, 15000), links: array(link, 5000),
  journal: array(journalEntry, 5000), history: array(event, 5000),
  skills: array(skillLink, 2000), exchange: array(exchangeReceipt, 5000),
  agentTasks: storedList(task, 1000), boardAccess: storedList(access, 100),
  completionApprovals: storedList(approval, 1000),
});

export type Plan = Parsed<typeof plan>;
export type Task = Parsed<typeof task>;
export type Goal = Parsed<typeof projectGoal>;
export type TaskStatus = Parsed<typeof taskStatus>;
export type Runtime = Parsed<typeof runtime>;
export type Project = Parsed<typeof project>;
export type Claim = Parsed<typeof evidence>;
export type CenterSettings = Parsed<typeof centerSettings>;
export type SkillLink = Parsed<typeof skillLink>;
export type Due = Parsed<typeof deadline>;
export type ProjectEvent = Parsed<typeof event>;
export const defaultCenterSettings: CenterSettings = { language: "auto", model: null, slot: null,
  maxCandidates: 10, timeoutSeconds: 45, autoCandidates: false, defaultMethod: "", defaultCriteria: [] };

export function approvedPlan(value: Project): Plan { return value.baselines.at(-1)!.plan; }
export function currentPlan(value: Project): Plan {
  const approved = approvedPlan(value);
  return value.agentTasks.length ? { ...approved, tasks: [...approved.tasks, ...value.agentTasks] } : approved;
}

export function taskIndex(tasks: Task[]) {
  const byId = new Map(tasks.map(item => [item.id, item]));
  const parents = new Set(tasks.flatMap(item => item.parentId ? [item.parentId] : []));
  return { byId, executable: new Set(tasks.filter(item => item.kind === "task" && !parents.has(item.id)).map(item => item.id)) };
}

export function checkedPlan(input: unknown, skills: readonly SkillLink[]): Plan {
  const data = plan(input);
  unique(data.tasks, item => item.id, "$.tasks");
  const { byId, executable } = taskIndex(data.tasks);
  const knownSkills = new Set(skills.map(item => item.id));
  const checkRefs = (ids: string[]) => {
    unique(ids, x => x, "$.skills");
    if (ids.some(id => !knownSkills.has(id))) reject("$.skills", "unknown skill reference");
  };
  checkRefs(data.goal.skills);
  const seen = new Set<string>();
  for (const item of data.tasks) {
    unique(item.criteria, c => c.id, "$.criteria");
    unique(item.dependencies, id => id, "$.dependencies");
    checkRefs(item.skills);
    if (item.parentId && (!byId.has(item.parentId) || item.parentId === item.id)) reject("$.parentId", "missing or self parent");
    if (item.dependencies.some(id => id === item.id || !executable.has(id)) || (item.dependencies.length && !executable.has(item.id))) {
      reject("$.dependencies", "dependencies must connect executable tasks without self references");
    }
    for (const c of item.criteria) {
      if (seen.has(c.id)) reject("$.criteria", "duplicate criterion across tasks");
      seen.add(c.id);
    }
  }
  // Iterative validation supports long chains without relying on call-stack depth.
  const indegree = new Map(data.tasks.map(item => [item.id, 0]));
  const followers = new Map<string, string[]>();
  for (const item of data.tasks) {
    const edges = new Set([...item.dependencies, ...(item.parentId ? [item.parentId] : [])]);
    indegree.set(item.id, edges.size);
    for (const parent of edges) {
      const row = followers.get(parent) ?? [];
      row.push(item.id);
      followers.set(parent, row);
    }
  }
  const queue = [...indegree].filter(([, depth]) => depth === 0).map(([id]) => id);
  for (let i = 0; i < queue.length; i++) for (const child of followers.get(queue[i]) ?? []) {
    const next = indegree.get(child)! - 1;
    indegree.set(child, next);
    if (next === 0) queue.push(child);
  }
  if (queue.length !== data.tasks.length) reject("$.tasks", "parent/dependency cycle");
  return data;
}

export function checkedProject(input: unknown): Project {
  const value = project(input);
  unique(value.skills, item => item.id, "$.skills");
  unique(value.skills.filter(item => item.projection), item => JSON.stringify([item.sourceProjectId, item.projection!.id]), "$.skills");
  if (value.skills.some(item => item.projection ? !item.sourceProjectId || item.sourceRevision === null : item.sourceProjectId !== null || item.sourceRevision !== null)) {
    reject("$.skills", "invalid projection provenance");
  }
  checkedPlan(currentPlan(value), value.skills);
  if (value.agentTasks.some(item => item.mandatory || item.kind !== "task" || item.parentId !== null || item.dependencies.length)) {
    reject("$.agentTasks", "session agents can only add standalone optional tasks");
  }
  if (value.baselines.some((item, index) => item.revision !== index + 1)) reject("$.baselines", "invalid plan revision chain");
  const historicalTasks = new Set([...value.baselines.flatMap(item => item.plan.tasks.map(task => task.id)), ...value.agentTasks.map(item => item.id)]);
  for (const row of [value.runtime, value.evidence, value.links, value.journal]) {
    if (row.some(item => !historicalTasks.has(item.taskId))) reject("$.tasks", "unknown task reference");
  }
  unique(value.runtime, item => item.taskId, "$.runtime");
  const states = new Map(value.runtime.map(item => [item.taskId, item]));
  if (currentPlan(value).tasks.some(item => {
    const state = states.get(item.id);
    return !state || state.steps.some(index => index >= item.steps.length);
  })) reject("$.runtime", "missing task state or invalid checklist");
  for (const entry of value.evidence) {
    const state = states.get(entry.taskId);
    if (!state || entry.assessmentRevision > state.assessmentRevision) reject("$.evidence", "invalid assessment revision");
  }
  unique(value.evidence, item => item.id, "$.evidence");
  unique(value.links, item => JSON.stringify([item.taskId, item.sessionId]), "$.links");
  unique(value.journal, item => item.id, "$.journal");
  unique(value.exchange, item => item.id, "$.exchange");
  unique(value.boardAccess, item => item.sessionId, "$.boardAccess");
  unique(value.completionApprovals, item => JSON.stringify([item.taskId, item.sessionId]), "$.completionApprovals");
  if (value.completionApprovals.some(item => !historicalTasks.has(item.taskId) || !value.boardAccess.some(access => access.sessionId === item.sessionId))) {
    reject("$.completionApprovals", "unknown task or session access");
  }
  return value;
}

export function addEvent(project: Project, event: ProjectEvent) {
  project.history.push(event);
  if (project.history.length > 5000) project.history.shift();
}

export function planDiff(before: Plan | null, after: Plan, skills: SkillLink[]) {
  const old = before ? taskIndex(before.tasks) : null;
  const next = taskIndex(after.tasks);
  const rows = [...new Set([...(old?.byId.keys() ?? []), ...next.byId.keys()])].flatMap(id => {
    const previous = old?.byId.get(id) ?? null;
    const candidate = next.byId.get(id) ?? null;
    if (equivalent(previous, candidate) && old?.executable.has(id) === next.executable.has(id)) return [];
    return [{ id, label: candidate?.title ?? previous!.title,
      kind: previous === null ? "added" as const : candidate === null ? "removed" as const : "changed" as const,
      before: previous, after: candidate }];
  });
  const targets = (indexed: typeof next | null) => [...(indexed?.executable ?? [])].filter(id => indexed?.byId.get(id)?.mandatory).length;
  return { rows, beforeGoal: before?.goal ?? null, afterGoal: after.goal,
    demands: { before: targets(old), after: targets(next), skills: skills.filter(item => after.goal.skills.includes(item.id)).map(item => item.title) } };
}

export function acceptedClaim(value: Claim, item: Task, assessmentRevision: number): boolean {
  return value.taskId === item.id && value.decision === "accepted" && value.assessmentRevision === assessmentRevision &&
    value.source.freshness === "current" && !["teacher-feedback", "graph-context", "self-report"].includes(value.source.type) &&
    (value.assurance === "user-confirmed" || value.assurance === "independently-verified");
}

export function assessProject(project: Project, now = Date.now()) {
  const { byId, executable } = taskIndex(currentPlan(project).tasks);
  const entries = new Map(project.runtime.map(item => [item.taskId, item]));
  const evidence = new Map<string, Claim[]>();
  for (const entry of project.evidence) {
    const rows = evidence.get(entry.taskId) ?? [];
    rows.push(entry);
    evidence.set(entry.taskId, rows);
  }
  const tasks = new Map<string, { status: TaskStatus; blockers: string[]; missing: string[]; proof: number; overdue: boolean; runnable: boolean }>();
  const mandatory = { done: 0, total: 0, waived: 0, archived: 0 };
  const optional = { done: 0, total: 0, waived: 0, archived: 0 };
  for (const [id, item] of byId) {
    const runtime = entries.get(id);
    const blockers = item.dependencies.filter(id => entries.get(id)?.status !== "done");
    const claims = (evidence.get(id) ?? []).filter(entry => acceptedClaim(entry, item, runtime?.assessmentRevision ?? 1));
    const supported = new Set(claims.map(entry => entry.criterionId));
    const missing = item.criteria.filter(c => c.required && !supported.has(c.id)).map(c => c.id);
    const declared = runtime?.status ?? "backlog";
    const status = !runtime?.manualStatus && blockers.length && ["backlog", "ready", "in_progress", "review"].includes(declared) ? "blocked" : declared;
    const overdue = Boolean(item.due && Date.parse(item.due.at) < now && !["done", "waived", "archived"].includes(status));
    const runnable = executable.has(item.id);
    tasks.set(id, { status, blockers, missing, proof: claims.length, overdue, runnable });
    if (!runnable) continue;
    const group = item.mandatory ? mandatory : optional;
    group.total++;
    if (status === "done") group.done++;
    if (status === "waived") group.waived++;
    if (status === "archived") group.archived++;
  }
  const next = [...executable].map(id => byId.get(id)!)
    .filter(item => {
      const state = tasks.get(item.id)!;
      return state.blockers.length === 0 && ["ready", "in_progress"].includes(state.status);
    })
    .sort((a, b) => b.priority - a.priority || (a.due?.at ?? "~").localeCompare(b.due?.at ?? "~") || a.id.localeCompare(b.id));
  return { tasks, mandatory, optional, next };
}

const allowed: Record<TaskStatus, TaskStatus[]> = {
  backlog: ["ready", "blocked", "archived", "waived"],
  ready: ["backlog", "in_progress", "blocked", "archived", "waived"],
  in_progress: ["backlog", "ready", "blocked", "review", "archived", "waived"],
  blocked: ["backlog", "ready", "archived", "waived"],
  review: ["in_progress", "blocked", "done", "archived", "waived"],
  done: ["in_progress", "review", "archived"], waived: ["backlog", "archived"], archived: ["backlog"],
};
export function transitionOptions(status: TaskStatus): TaskStatus[] { return allowed[status]; }

export function reopenInvalid(project: Project, now: string, reason: string): void {
  // A reopened dependency can invalidate more than one layer of completed tasks.
  const { byId, executable } = taskIndex(currentPlan(project).tasks);
  const runtime = new Map(project.runtime.map(row => [row.taskId, row]));
  const dependents = new Map<string, string[]>();
  const queue: string[] = [];
  const status = assessProject(project).tasks;
  for (const [id, item] of byId) {
    if (!executable.has(id)) continue;
    for (const prerequisite of item.dependencies) {
      const followers = dependents.get(prerequisite) ?? [];
      followers.push(id);
      dependents.set(prerequisite, followers);
    }
    const result = status.get(id)!;
    if (result.status !== "done" || result.blockers.length || result.missing.length || result.proof === 0) queue.push(id);
  }
  const processed = new Set<string>();
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i];
    if (processed.has(id)) continue;
    processed.add(id);
    const row = runtime.get(id);
    if (row?.status === "done" && !row.manualStatus) {
      Object.assign(row, { status: "review", reason, changedAt: now });
      addEvent(project, { kind: "transition", taskId: id, at: now, reason, details: ["done", "review"] });
    }
    for (const follower of dependents.get(id) ?? []) if (runtime.get(follower)?.status === "done") queue.push(follower);
  }
}

export function transition(project: Project, item: Task, row: Runtime, target: TaskStatus, reason: string, confirmed: boolean, at: string) {
  if (project.archived) throw new Error("Restore the project before changing execution");
  const result = assessProject(project).tasks.get(item.id);
  if (!result) throw new Error("Task unavailable");
  if (row.status === target) return false;
  if (!result.runnable && !(target === "archived" || (row.status === "archived" && target === "backlog"))) {
    throw new Error("Milestones and group tasks can be archived or restored");
  }
  if (!allowed[row.status].includes(target)) throw new Error("Invalid task transition");
  if (["ready", "in_progress", "review", "done"].includes(target) && result.blockers.length) {
    throw new Error("Unfinished prerequisites: " + result.blockers.map(id => currentPlan(project).tasks.find(task => task.id === id)?.title ?? id).join(", "));
  }
  if (["blocked", "waived", "archived"].includes(target) || row.status === "done" || row.status === "waived") {
    if (!reason.trim()) throw new Error("Supply a reason for this transition");
  }
  if (target === "review" && !project.evidence.some(entry => entry.taskId === item.id && entry.assessmentRevision === row.assessmentRevision &&
      ["candidate", "accepted"].includes(entry.decision) && entry.source.freshness === "current" &&
      !["teacher-feedback", "graph-context"].includes(entry.source.type))) {
    throw new Error("Submit current task evidence before moving to review");
  }
  if (target === "done") {
    if (!confirmed) throw new Error("Explicit completion confirmation is required");
    if (result.missing.length || !result.proof) throw new Error("Missing accepted evidence: " + (item.criteria
      .filter(c => result.missing.includes(c.id)).map(c => c.title).join(", ") || item.objective));
  }
  if ((target === "waived" || target === "archived") && !confirmed) throw new Error("Confirm the exception or archive");
  const before = row.status;
  Object.assign(row, { status: target, reason, changedAt: at, manualStatus: false });
  addEvent(project, { at, kind: "transition", taskId: item.id, reason, details: [before, target] });
  reopenInvalid(project, at, "dependency-or-evidence-review");
  return true;
}

export function moveManually(project: Project, item: Task, row: Runtime, target: TaskStatus, at: string) {
  if (project.archived) throw new Error("Restore the project before changing execution");
  const result = assessProject(project).tasks.get(item.id);
  if (!result?.runnable) throw new Error("Only executable tasks can be moved on the board");
  if (row.status === target && result.status === target) return false;
  Object.assign(row, { status: target, reason: "", changedAt: at, manualStatus: true });
  addEvent(project, { at, kind: "transition", taskId: item.id, reason: "manual-status", details: [result.status, target] });
  reopenInvalid(project, at, "dependency-or-evidence-review");
  return true;
}

