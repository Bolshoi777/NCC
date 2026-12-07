import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { PluginBackendContext } from "learnharness-plugin-api";
import { digest } from "../../shared/atomic-store.ts";
import { addEvent, approvedPlan, assessProject, centerSettings, checkedPlan, checkedProject, currentPlan, evidence, journalEntry,
  MAX_PROJECTS, moveManually, plan, planDiff, projectGoal, reopenInvalid, taskIndex, taskStatus, transition } from "../../shared/command-domain.ts";
import type { Claim, Plan, Project, SkillLink, Task } from "../../shared/command-domain.ts";
import { parseTransfer } from "../../shared/exchange.ts";
import type { SkillExchange, TaskExchange } from "../../shared/exchange.ts";
import { checkedSource, excerpts, learnerExcerpts, NativeRead } from "../../shared/native-read.ts";
import { equivalent, MAX_IMPORT, note, opaque, short } from "../../shared/skill-domain.ts";
import { array, bool, boundedJson, decodeJson, hexDigest, integer, nullable, oneOf, shape, text, timestamp, uuid } from "../../shared/validation.ts";
import { CommandStore } from "./store.ts";
import type { State } from "./store.ts";
import { choice, CommandInference } from "./inference.ts";
import { registerBoardTools, completionFingerprint } from "./board-tools.ts";

const wanted = { expected: integer(0) };
const scope = shape({ projectId: nullable(uuid) });
const editPlan = shape({ ...wanted, projectId: uuid, plan, reason: short });
const jsonText = text(MAX_IMPORT);
const pickup = shape({ projectId: nullable(uuid), expected: integer(0), json: jsonText });
const backup = shape({ schema: oneOf("nexus.command-center"), version: integer(1, 1), createdAt: timestamp, project: checkedProject });
type Backup = ReturnType<typeof backup>;

function getProject(state: Readonly<State>, id: string): Project {
  const match = state.projects.find(item => item.id === id);
  if (!match) throw new Error("Project unavailable");
  return match;
}
function getTask(project: Project, id: string): Task {
  const match = currentPlan(project).tasks.find(item => item.id === id);
  if (!match) throw new Error("Task unavailable");
  return match;
}
function active(project: Project) {
  if (project.archived) throw new Error("Restore the project before editing");
  return project;
}
function runtime(project: Project, taskId: string) {
  const match = project.runtime.find(item => item.taskId === taskId);
  if (!match) throw new Error("Task state unavailable");
  return match;
}

function preparePlan(state: Readonly<State>, id: string, value: Plan) {
  const previous = state.projects.find(item => item.id === id);
  if (previous?.archived) throw new Error("Restore the project before publishing a revision");
  if (state.deleted.includes(id)) throw new Error("This project ID was deleted");
  if (!previous && state.projects.length >= MAX_PROJECTS) throw new Error("Project limit reached");
  const next = checkedPlan(value, previous?.skills ?? []);
  const before = previous ? approvedPlan(previous) : null;
  if (previous) {
    const incoming = new Set(next.tasks.map(item => item.id));
    checkedPlan({ ...next, tasks: [...next.tasks, ...previous.agentTasks.filter(item => !incoming.has(item.id))] }, previous.skills);
  }
  const diff = planDiff(before, next, previous?.skills ?? []);
  if (previous && before && diff.rows.some(row => row.kind === "removed" && runtime(previous, row.id).status !== "archived")) {
    throw new Error("Archive a task before removing it from the approved plan");
  }
  return { previous, before, next, diff };
}

function publish(state: State, id: string, candidate: Plan, reason: string, at: string) {
  const { previous, before, next, diff } = preparePlan(state, id, candidate);
  if (equivalent(next, before)) return false;
  const project: Project = previous ?? { id, revision: 1, archived: false, baselines: [], runtime: [], evidence: [], links: [],
    journal: [], history: [], skills: [], exchange: [], agentTasks: [], boardAccess: [], completionApprovals: [] };
  const old = previous ? taskIndex(currentPlan(previous).tasks) : null;
  const nextIndex = taskIndex(next.tasks);
  const known = new Map(project.runtime.map(item => [item.taskId, item]));
  for (const item of next.tasks) {
    const row = known.get(item.id);
    const prior = old?.byId.get(item.id);
    if (!row) {
      project.runtime.push({ taskId: item.id, status: "backlog", reason: "", assessmentRevision: 1, changedAt: at, steps: [], labels: [], manualStatus: false });
      continue;
    }
    const changed = !prior || !equivalent([prior.objective, prior.criteria, prior.kind, old?.executable.has(item.id)],
      [item.objective, item.criteria, item.kind, nextIndex.executable.has(item.id)]);
    if (!equivalent(prior?.steps, item.steps)) row.steps = [];
    if (!changed) continue;
    row.assessmentRevision++;
    if (row.status === "done" && !row.manualStatus) {
      Object.assign(row, { status: "review", reason: "plan-revised", changedAt: at });
      addEvent(project, { kind: "transition", taskId: item.id, at, reason: "plan-revised", details: ["done", "review"] });
    }
  }
  project.agentTasks = project.agentTasks.filter(item => !nextIndex.byId.has(item.id));
  project.baselines.push({ revision: project.baselines.length + 1, at, reason, plan: next });
  if (previous) project.revision++;
  else {
    state.projects.push(project);
    state.activeId = id;
  }
  addEvent(project, { at, kind: "plan", taskId: null, reason,
    details: ["mandatory: " + diff.demands.before + " → " + diff.demands.after, ...diff.rows.slice(0, 4999).map(item => item.kind + " · " + item.label)] });
  reopenInvalid(project, at, "plan-revised");
  return true;
}

function sourceKey(claim: Claim) {
  const src = claim.source;
  if (src.sessionId) return JSON.stringify(["session", src.sessionId, src.ref]);
  if (src.graphNodeId) return JSON.stringify(["graph", src.graphNodeId]);
  return JSON.stringify([src.type, src.ref.trim() || claim.fact.trim()]);
}

function recordClaim(project: Project, item: Claim, read: NativeRead, at: string) {
  active(project);
  const task = getTask(project, item.taskId);
  const row = runtime(project, item.taskId);
  const previous = project.evidence.find(entry => entry.id === item.id);
  if (!taskIndex(currentPlan(project).tasks).executable.has(task.id)) throw new Error("Attach evidence to an executable task");
  if (previous && (previous.taskId !== item.taskId || previous.decision === "revoked" || previous.decision === "rejected")) {
    throw new Error("This evidence cannot be edited");
  }
  if (item.decision === "revoked" || item.decision === "rejected") {
    if (!previous || !item.reason.trim()) throw new Error("Select an existing record and state a reason");
    Object.assign(item, { ...previous, decision: item.decision, reason: item.reason });
  } else {
    if (row.status === "archived") throw new Error("Restore the task before adding evidence");
    if (item.assessmentRevision !== row.assessmentRevision) throw new Error("Task criteria changed; reload them before reviewing");
    if (item.criterionId && !task.criteria.some(c => c.id === item.criterionId)) throw new Error("Unknown criterion");
    if (previous && (previous.source.sessionId || previous.source.graphNodeId) && sourceKey(previous) !== sourceKey(item)) throw new Error("Native provenance is read-only");
    if (item.source.sessionId && !project.links.some(link => link.taskId === task.id && link.sessionId === item.source.sessionId)) {
      throw new Error("Link the session to this task first");
    }
    if (item.source.type === "external-artifact" && !item.source.ref.trim()) throw new Error("Enter an external reference");
    item.source = checkedSource(read, item.source);
    if (item.decision === "accepted") {
      if (item.assurance === "ai-suggested" || item.assurance === "unknown") throw new Error("Review the claim explicitly before accepting it");
      if (item.assurance !== "self-reported" && !item.reviewer.trim()) throw new Error("Reviewer required");
      if (item.assurance === "independently-verified" && (!item.result.trim() ||
          !task.criteria.some(c => c.id === item.criterionId && c.oracle.trim()) ||
          ["self-report", "teacher-feedback", "graph-context"].includes(item.source.type))) {
        throw new Error("Independent verification needs a criterion oracle and an observed result");
      }
    }
  }
  if (equivalent(item, previous)) return false;
  if (!previous && project.evidence.some(entry => entry.taskId === item.taskId && entry.decision === item.decision &&
      entry.assurance === item.assurance && entry.criterionId === item.criterionId && entry.assessmentRevision === item.assessmentRevision &&
      entry.source.fingerprint === item.source.fingerprint && sourceKey(entry) === sourceKey(item))) return false;
  if (previous) Object.assign(previous, item);
  else project.evidence.push(item);
  project.revision++;
  addEvent(project, { at, kind: "evidence", taskId: item.taskId, reason: item.reason, details: [item.id, item.decision, item.assurance] });
  reopenInvalid(project, at, "evidence-changed");
  return true;
}

function syncSources(project: Project, read: NativeRead, max: number, keep: boolean, at: string) {
  const details: string[] = [];
  const candidates: Claim[] = [];
  const states = new Map(project.runtime.map(item => [item.taskId, item]));
  const { byId, executable } = taskIndex(currentPlan(project).tasks);
  const already = new Set(project.evidence.map(item => JSON.stringify([item.taskId, sourceKey(item), item.source.fingerprint, item.assessmentRevision])));
  for (const entry of project.evidence) {
    if (!entry.source.sessionId && !entry.source.graphNodeId) continue;
    const hash = read.observe(entry.source);
    const linked = !entry.source.sessionId || project.links.some(link => link.taskId === entry.taskId && link.sessionId === entry.source.sessionId);
    const next = !linked ? "stale" : !hash ? "missing" : !entry.source.fingerprint ? "unverified" : hash !== entry.source.fingerprint ? "stale" : "current";
    if (entry.source.freshness === next) continue;
    entry.source.freshness = next;
    details.push(entry.id + " · " + next);
  }
  let considered = 0;
  for (const item of project.links) {
    const session = read.session(item.sessionId);
    const status = session ? "current" : "missing";
    const title = session?.title.slice(0, 500) ?? item.title;
    if (item.status !== status || item.title !== title) {
      Object.assign(item, { status, title });
      details.push(item.sessionId + " · " + status);
    }
    const task = byId.get(item.taskId);
    const row = states.get(item.taskId);
    if (!task || !row || !session || project.archived || !executable.has(task.id) ||
        ["archived", "waived"].includes(row.status) || considered >= max) continue;
    for (const entry of learnerExcerpts(session, max)) {
      if (considered++ >= max) break;
      const claim: Claim = { id: randomUUID(), taskId: item.taskId, criterionId: task.criteria.length === 1 ? task.criteria[0].id : null,
        source: { type: entry.type, sessionId: session.id, graphNodeId: null, ref: entry.id, fingerprint: entry.fingerprint, freshness: "current" },
        observedAt: entry.at, fact: entry.text, method: "native-record", reviewer: "", limitations: "", result: "",
        assurance: "unknown", assessmentRevision: row.assessmentRevision, decision: "candidate", reason: "" };
      const key = JSON.stringify([claim.taskId, sourceKey(claim), claim.source.fingerprint, claim.assessmentRevision]);
      if (already.has(key)) continue;
      already.add(key);
      candidates.push(claim);
      if (keep && project.evidence.length < 15000) { project.evidence.push(claim); details.push(claim.id + " · candidate"); }
    }
  }
  if (details.length) {
    project.revision++;
    addEvent(project, { at, kind: "native", taskId: null, reason: "reconcile", details: details.slice(0, 5000) });
    reopenInvalid(project, at, "source-changed");
  }
  return { candidates, changed: details.length > 0 };
}

type Transfer = Backup | SkillExchange;
function parseImport(json: string): Transfer {
  const raw = decodeJson(json, MAX_IMPORT);
  if (raw && typeof raw === "object" && "schema" in raw && raw.schema === "nexus.command-center") return backup(raw);
  const data = parseTransfer(json);
  if (data.schema !== "nexus.exchange" || data.kind !== "skill-projection") throw new Error("Choose a project backup or skill projection");
  return data;
}

type PreviewRow = { title: string; id: string; state: "added" | "updated" | "stale" | "conflict" | "duplicate" | "missing" };
const ordered = (records: SkillExchange["records"]) => [...records].sort((a, b) => a.id.localeCompare(b.id));
function portable(project: Project): Project {
  return { ...project, boardAccess: [], completionApprovals: [] };
}
function importPreview(state: Readonly<State>, data: Transfer, destination: string | null): PreviewRow[] {
  if (data.schema === "nexus.command-center") {
    const incoming = data.project;
    const old = state.projects.find(item => item.id === incoming.id);
    const identity = digest(portable(incoming));
    return [{ id: incoming.id, title: currentPlan(incoming).goal.title,
      state: old ? digest(portable(old)) === identity || old.history.some(e => e.reason === "backup-import" && e.details[0] === identity) ? "duplicate" :
        old.revision > incoming.revision ? "stale" : "conflict" :
        state.deleted.includes(incoming.id) || state.projects.length >= MAX_PROJECTS ? "conflict" : "added" }];
  }
  if (!destination) throw new Error("Select a project to receive the skill projection");
  const project = active(getProject(state, destination));
  const records = ordered(data.records);
  const identity = digest({ ...data, records });
  const content = digest(records);
  const prior = project.exchange.find(item => item.id === data.exportId);
  const latest = project.exchange.filter(item => item.projectId === data.sourceProjectId)
    .reduce<number>((max, item) => Math.max(max, item.revision), -1);
  const same = project.exchange.find(item => item.projectId === data.sourceProjectId && item.revision === data.sourceRevision);
  const restriction = prior ? prior.digest === identity ? "duplicate" : "conflict" :
    data.sourceRevision < latest ? "stale" : same ? same.contentDigest === content ? "duplicate" : "conflict" : null;
  const matching = new Map(project.skills.flatMap(item => item.sourceProjectId === data.sourceProjectId && item.projection ? [[item.projection.id, item]] : []));
  const ids = new Set(records.map(item => item.id));
  const rows: PreviewRow[] = records.map(item => ({ title: item.title, id: item.id, state: restriction ??
    (matching.has(item.id) ? equivalent(matching.get(item.id)?.projection, item) ? "duplicate" : "updated" : "added") }));
  if (!restriction) {
    for (const [id, skill] of matching) if (!ids.has(id)) rows.push({ title: skill.title, id, state: "missing" });
    if (project.skills.length + rows.filter(row => row.state === "added").length > 2000) throw new Error("Project skill limit reached");
  }
  return rows;
}

function keepImport(state: State, data: Transfer, destination: string | null, at: string) {
  const rows = importPreview(state, data, destination);
  if (rows.some(item => item.state === "stale" || item.state === "conflict")) throw new Error("Conflicting or older import");
  if (data.schema === "nexus.command-center") {
    if (rows[0].state !== "added") return false;
    const project = checkedProject(data.project);
    project.boardAccess = [];
    project.completionApprovals = [];
    for (const item of project.evidence) if (item.source.sessionId || item.source.graphNodeId) item.source.freshness = "unverified";
    for (const link of project.links) link.status = "missing";
    reopenInvalid(project, at, "backup-source-review");
    addEvent(project, { at, kind: "exchange", taskId: null, reason: "backup-import", details: [digest(portable(data.project))] });
    project.revision++;
    state.projects.push(project);
    state.activeId = project.id;
    return true;
  }
  const project = getProject(state, destination!);
  const identity = digest({ ...data, records: ordered(data.records) });
  const prior = project.exchange.some(item => item.projectId === data.sourceProjectId && item.revision === data.sourceRevision);
  if (prior) return false;
  for (const item of data.records) {
    const old = project.skills.find(ref => ref.sourceProjectId === data.sourceProjectId && ref.projection?.id === item.id);
    const entry: SkillLink = { id: old?.id ?? item.id, title: item.title.slice(0, 500), sourceProjectId: data.sourceProjectId,
      projection: item, sourceRevision: data.sourceRevision };
    if (old) Object.assign(old, entry);
    else {
      if (project.skills.some(ref => ref.id === entry.id)) entry.id = randomUUID();
      project.skills.push(entry);
    }
  }
  for (const row of rows.filter(item => item.state === "missing")) {
    const ref = project.skills.find(entry => entry.sourceProjectId === data.sourceProjectId && entry.projection?.id === row.id);
    if (ref?.projection) ref.projection.status = "archived";
  }
  if (project.exchange.length >= 5000) throw new Error("Exchange history limit reached");
  project.exchange.push({ id: data.exportId, digest: identity, contentDigest: digest(ordered(data.records)),
    projectId: data.sourceProjectId, revision: data.sourceRevision });
  project.revision++;
  addEvent(project, { at, kind: "exchange", taskId: null, reason: "skill-projection", details: rows.map(row => row.title + " · " + row.state) });
  return true;
}

function exportExchange(project: Project, at: string): TaskExchange {
  const keys = new Map(project.skills.map(item => [item.id, item.projection?.id ?? item.id]));
  const { byId } = taskIndex(currentPlan(project).tasks);
  const records: TaskExchange["records"] = [];
  for (const item of project.evidence) {
    const task = byId.get(item.taskId);
    if (!task || !["accepted", "candidate"].includes(item.decision) || item.source.freshness !== "current" || item.source.type === "graph-context") continue;
    const criterion = task.criteria.find(row => row.id === item.criterionId);
    const type = item.source.type;
    for (const ref of task.skills) {
      const skillId = keys.get(ref);
      if (!skillId) continue;
      const hash = digest([item.id, skillId]).slice(0, 32);
      const id = [hash.slice(0, 8), hash.slice(8, 12), "5" + hash.slice(13, 16), "8" + hash.slice(17, 20), hash.slice(20)].join("-");
      records.push({ id, taskId: item.taskId, skillId, criterionId: criterion?.skillCriterionId ?? null,
        summary: item.fact.slice(0, 1000), evidenceType: type, sessionId: item.source.sessionId,
        sourceRef: item.source.ref, observedAt: item.observedAt, assurance: item.assurance, status: "candidate" });
      if (records.length > 5000) throw new Error("Projection exceeds the exchange limit");
    }
  }
  return { schema: "nexus.exchange", version: 1, kind: "task-evidence", exportId: randomUUID(), createdAt: at,
    sourcePlugin: "nexus-command-center", sourceProjectId: project.id, sourceRevision: project.revision, records };
}

function markdown(project: Project) {
  const data = currentPlan(project);
  const assessed = assessProject(project);
  const safe = (value: string) => value.replace(/[\r\n]+/g, " ").replace(/[\\<>{}[\]\u0000]/g, character => "\\" + character);
  const lines = ["# " + safe(data.goal.title), "", safe(data.goal.goal), "",
    "Required / Обязательные: " + assessed.mandatory.done + "/" + assessed.mandatory.total,
    "Optional / Необязательные: " + assessed.optional.done + "/" + assessed.optional.total, ""];
  for (const task of data.tasks) {
    lines.push("## " + safe(task.title), "",
      [assessed.tasks.get(task.id)?.status, task.due?.at, task.due?.zone].filter(Boolean).join(" · "), "", safe(task.objective), "");
  }
  for (const item of project.journal) lines.push("- " + item.at + " · " + item.type + " · " + safe(item.detail));
  return lines.join("\n") + "\n";
}

export async function activate(context: PluginBackendContext) {
  const store = new CommandStore(context.dataDirectory, context.signal);
  const inference = new CommandInference(context);
  const secret = randomBytes(32);
  const releases: (() => void)[] = [];
  const tools = registerBoardTools(context, store);
  releases.push(tools.dispose);
  const sign = (name: string, value: unknown) => createHmac("sha256", secret).update(name + ":" + digest(value)).digest("hex");
  const verify = (name: string, value: unknown, token: string) => {
    if (!timingSafeEqual(Buffer.from(token, "hex"), Buffer.from(sign(name, value), "hex"))) throw new Error("Preview this change before confirming");
  };
  function version(state: Readonly<State>, expected: number) {
    if (state.revision !== expected) throw new Error("Revision conflict. Refresh the project before retrying.");
  }
  function rpc(name: string, handler: (input: unknown) => unknown | Promise<unknown>) {
    releases.push(context.handle(name, input => {
      context.signal.throwIfAborted();
      boundedJson(input, name.includes("import") ? MAX_IMPORT * 2 + 4096 : MAX_IMPORT);
      return handler(input);
    }));
  }
  function tx<T>(name: string, parser: (input: unknown) => T, apply: (draft: State, value: T, at: string) => boolean) {
    const request = shape({ requestId: uuid, ...wanted, body: parser });
    rpc(name, async input => {
      const arg = request(input);
      const result = await store.mutate({ id: arg.requestId, hash: digest([name, arg]), expected: arg.expected },
        (draft, at) => apply(draft, arg.body, at));
      if (result.changed && ["board-access", "project-archive", "delete-project"].includes(name)) await tools.reload();
      if (result.changed) context.events.emit("changed", { revision: result.revision });
      return result;
    });
  }

  rpc("snapshot", input => {
    const { projectId } = scope(input);
    return store.read(state => ({ revision: state.revision, settings: state.settings,
      projects: state.projects.map(item => ({ id: item.id, title: currentPlan(item).goal.title, archived: item.archived,
        progress: assessProject(item).mandatory })), activeId: state.activeId,
      project: state.projects.find(item => item.id === (projectId ?? state.activeId)) ?? null }));
  });
  tx("select", scope, (state, { projectId }) => {
    if (projectId) getProject(state, projectId);
    if (state.activeId === projectId) return false;
    state.activeId = projectId;
    return true;
  });
  tx("settings", centerSettings, (state, value) => {
    if (value.model && value.slot) throw new Error("Choose either a model or a slot");
    if (equivalent(state.settings, value)) return false;
    state.settings = value;
    return true;
  });
  rpc("preview-plan", input => {
    const arg = editPlan(input);
    return store.read(state => {
      version(state, arg.expected);
      const { next, diff } = preparePlan(state, arg.projectId, arg.plan);
      return { next, diff, token: sign("plan", { ...arg, plan: next }) };
    });
  });
  tx("commit-plan", shape({ ...wanted, projectId: uuid, plan, reason: short, token: hexDigest }), (draft, body, at) => {
    const { token, ...arg } = body;
    version(draft, arg.expected);
    verify("plan", arg, token);
    return publish(draft, arg.projectId, arg.plan, arg.reason, at);
  });
  tx("project-archive", shape({ projectId: uuid, archived: bool, reason: short }), (draft, body, at) => {
    const project = getProject(draft, body.projectId);
    if (project.archived === body.archived) return false;
    project.archived = body.archived;
    project.revision++;
    addEvent(project, { at, kind: "project", taskId: null, reason: body.reason, details: [body.archived ? "archived" : "restored"] });
    return true;
  });
  tx("delete-project", shape({ projectId: uuid, title: short }), (draft, body) => {
    const project = getProject(draft, body.projectId);
    if (!project.archived || currentPlan(project).goal.title !== body.title || project.evidence.length || project.links.length || project.journal.length) {
      throw new Error("Permanent removal requires an archived project with no evidence, journal, or session links and an exact title");
    }
    draft.projects = draft.projects.filter(item => item !== project);
    draft.deleted.push(project.id);
    if (draft.activeId === project.id) draft.activeId = null;
    return true;
  });
  tx("board-access", shape({ projectId: uuid, sessionId: opaque, grant: bool }), (state, body, at) => {
    const project = getProject(state, body.projectId);
    const found = project.boardAccess.some(item => item.sessionId === body.sessionId);
    if (found === body.grant) return false;
    if (body.grant) {
      active(project);
      if (state.projects.some(item => item !== project && item.boardAccess.some(grant => grant.sessionId === body.sessionId))) {
        throw new Error("This session already controls another project. Revoke that grant first.");
      }
      const session = new NativeRead(context.learning).session(body.sessionId);
      if (!session) throw new Error("Saved session unavailable");
      project.boardAccess.push({ sessionId: session.id, title: (session.title.trim() || session.id).slice(0, 500), at });
    } else {
      project.boardAccess = project.boardAccess.filter(item => item.sessionId !== body.sessionId);
      project.completionApprovals = project.completionApprovals.filter(item => item.sessionId !== body.sessionId);
    }
    project.revision++;
    addEvent(project, { at, kind: "board-access", taskId: null, reason: body.grant ? "grant" : "revoke", details: [body.sessionId] });
    return true;
  });
  tx("completion-approval", shape({ projectId: uuid, taskId: uuid, sessionId: opaque, grant: bool }), (state, body, at) => {
    const project = active(getProject(state, body.projectId));
    getTask(project, body.taskId);
    const old = project.completionApprovals.find(item => item.taskId === body.taskId && item.sessionId === body.sessionId);
    if (!body.grant && !old) return false;
    if (body.grant) {
      if (!project.boardAccess.some(item => item.sessionId === body.sessionId)) throw new Error("Grant the session board access first");
      const fingerprint = completionFingerprint(context.learning, project, body.taskId);
      if (old?.fingerprint === fingerprint) return false;
      project.completionApprovals = project.completionApprovals.filter(item => item !== old);
      project.completionApprovals.push({ taskId: body.taskId, sessionId: body.sessionId, at, fingerprint });
    } else project.completionApprovals = project.completionApprovals.filter(item => item !== old);
    project.revision++;
    addEvent(project, { at, kind: "board-access", taskId: body.taskId, reason: body.grant ? "approve-once" : "revoke-completion", details: [body.sessionId] });
    return true;
  });
  tx("move", shape({ projectId: uuid, taskId: uuid, status: taskStatus, reason: note, confirmed: bool }), (state, body, at) => {
    const project = getProject(state, body.projectId);
    const changed = transition(project, getTask(project, body.taskId), runtime(project, body.taskId), body.status, body.reason, body.confirmed, at);
    if (changed) {
      project.completionApprovals = project.completionApprovals.filter(item => item.taskId !== body.taskId);
      project.revision++;
    }
    return changed;
  });
  tx("move-manual", shape({ projectId: uuid, taskId: uuid, status: taskStatus }), (state, body, at) => {
    const project = getProject(state, body.projectId);
    const changed = moveManually(project, getTask(project, body.taskId), runtime(project, body.taskId), body.status, at);
    if (changed) {
      project.completionApprovals = project.completionApprovals.filter(item => item.taskId !== body.taskId);
      project.revision++;
    }
    return changed;
  });
  tx("step", shape({ projectId: uuid, taskId: uuid, index: integer(0, 99), checked: bool }), (state, body, at) => {
    const project = active(getProject(state, body.projectId));
    const task = getTask(project, body.taskId);
    const row = runtime(project, task.id);
    if (row.status === "archived" || body.index >= task.steps.length) throw new Error("Step unavailable");
    if (row.steps.includes(body.index) === body.checked) return false;
    row.steps = body.checked ? [...row.steps, body.index] : row.steps.filter(index => index !== body.index);
    project.revision++;
    addEvent(project, { at, kind: "steps", taskId: task.id, reason: "", details: [task.steps[body.index], body.checked ? "checked" : "unchecked"] });
    return true;
  });
  tx("journal", shape({ projectId: uuid, entry: journalEntry }), (state, body, at) => {
    const project = active(getProject(state, body.projectId));
    const entry = body.entry;
    getTask(project, entry.taskId);
    if (project.journal.some(item => item.id === entry.id)) return false;
    if (entry.type === "correction" && !project.journal.some(item => item.id === entry.relatesTo && item.taskId === entry.taskId && item.type === "error")) {
      throw new Error("Link the correction to an existing error for the task");
    }
    project.journal.push({ ...entry, at });
    project.revision++;
    addEvent(project, { at, kind: "journal", taskId: entry.taskId, reason: entry.type, details: [entry.detail] });
    return true;
  });
  tx("local-skill", shape({ projectId: uuid, id: uuid, title: short }), (state, body, at) => {
    const project = active(getProject(state, body.projectId));
    const current = project.skills.find(item => item.id === body.id);
    if (current?.projection) throw new Error("Imported records keep their source title");
    if (current?.title === body.title) return false;
    if (current) current.title = body.title;
    else project.skills.push({ id: body.id, title: body.title, sourceProjectId: null, projection: null, sourceRevision: null });
    project.revision++;
    addEvent(project, { at, kind: "exchange", taskId: null, reason: "local-skill", details: [body.title] });
    return true;
  });
  tx("evidence", shape({ projectId: uuid, claim: evidence }), (state, body, at) =>
    recordClaim(getProject(state, body.projectId), body.claim, new NativeRead(context.learning), at));
  tx("link", shape({ projectId: uuid, taskId: uuid, sessionId: opaque, action: oneOf("add", "remove") }), (state, body, at) => {
    const project = active(getProject(state, body.projectId));
    const task = getTask(project, body.taskId);
    if (!taskIndex(currentPlan(project).tasks).executable.has(task.id)) throw new Error("Link sessions to executable tasks");
    const link = project.links.find(item => item.taskId === body.taskId && item.sessionId === body.sessionId);
    if (body.action === "add") {
      if (link) return false;
      const session = new NativeRead(context.learning).session(body.sessionId);
      if (!session) throw new Error("Saved session unavailable");
      project.links.push({ taskId: task.id, sessionId: session.id, title: session.title.slice(0, 500), status: "current" });
    } else {
      if (!link) return false;
      project.links = project.links.filter(item => item !== link);
      for (const item of project.evidence) if (item.taskId === task.id && item.source.sessionId === body.sessionId) item.source.freshness = "stale";
      reopenInvalid(project, at, "session-unlinked");
    }
    project.revision++;
    addEvent(project, { at, kind: "native", taskId: task.id, reason: body.action, details: [body.sessionId] });
    return true;
  });

  rpc("reconcile", async input => {
    const { projectId } = shape({ projectId: uuid })(input);
    let output: ReturnType<typeof syncSources> | undefined;
    const result = await store.mutate(null, (state, at) => {
      output = syncSources(getProject(state, projectId), new NativeRead(context.learning), state.settings.maxCandidates, state.settings.autoCandidates, at);
      return output.changed;
    });
    if (result.changed) context.events.emit("changed", { revision: result.revision });
    return { ...result, candidates: output?.candidates ?? [] };
  });
  rpc("native-list", input => {
    const { kind, query, offset } = shape({ kind: oneOf("all", "teach", "practice", "graph"), query: text(300, 0), offset: integer(0, 100000) })(input);
    const term = query.trim().toLowerCase();
    const rows = kind === "graph" ? [...new NativeRead(context.learning).propositions().values()]
      .filter(node => (node.name + " " + node.statement).toLowerCase().includes(term))
      .map(node => ({ id: node.id, title: node.name.slice(0, 500), kind: "graph" as const, description: node.statement.slice(0, 1000) })) :
      context.learning.listSessions().filter(item => (kind === "all" || kind === item.kind) && item.title.toLowerCase().includes(term))
        .map(item => ({ id: item.id, title: item.title.slice(0, 500), kind: item.kind, description: item.updatedAt }));
    return { rows: rows.slice(offset, offset + 40), total: rows.length };
  });
  rpc("native-session", input => {
    const { id } = shape({ id: opaque })(input);
    const session = new NativeRead(context.learning).session(id);
    return session ? { id, title: session.title.slice(0, 500), kind: session.kind ?? "teach", excerpts: excerpts(session, 65) } : null;
  });

  rpc("models", input => { shape({})(input); return inference.models(); });
  rpc("cancel-model", input => inference.cancel(shape({ id: uuid })(input).id));
  rpc("generate", async input => {
    const body = shape({ id: uuid, projectId: nullable(uuid), ...choice, goal: projectGoal, instructions: note })(input);
    const data = await store.read(state => ({ settings: state.settings, project: body.projectId ? getProject(state, body.projectId) : undefined }));
    return inference.propose(body, data.settings, body.goal, data.project, body.instructions);
  });
  rpc("analyze", async input => {
    const body = shape({ id: uuid, projectId: uuid, taskId: uuid, sessionId: opaque, ...choice })(input);
    const data = await store.read(state => ({ project: active(getProject(state, body.projectId)), settings: state.settings, expected: state.revision }));
    if (!data.project.links.some(item => item.taskId === body.taskId && item.sessionId === body.sessionId)) throw new Error("Link the session first");
    const session = new NativeRead(context.learning).session(body.sessionId);
    if (!session) throw new Error("Saved session unavailable");
    const work = learnerExcerpts(session, data.settings.maxCandidates);
    if (!work.length) throw new Error("No saved learner work is available");
    const result = await inference.assess(body, data.settings, getTask(data.project, body.taskId),
      runtime(data.project, body.taskId).assessmentRevision, body.sessionId, work);
    const signed = { projectId: body.projectId, expected: data.expected, candidates: result.candidates };
    return { ...signed, nextSteps: result.nextSteps, token: sign("analysis", signed) };
  });
  tx("keep-analysis", shape({ projectId: uuid, ...wanted, candidates: array(evidence, 25), token: hexDigest }), (state, body, at) => {
    const { token, ...arg } = body;
    version(state, arg.expected);
    verify("analysis", arg, token);
    const project = getProject(state, arg.projectId);
    const read = new NativeRead(context.learning);
    return arg.candidates.map(item => recordClaim(project, item, read, at)).some(Boolean);
  });

  rpc("preview-import", input => {
    const { json, projectId, expected } = pickup(input);
    const data = parseImport(json);
    return store.read(state => {
      version(state, expected);
      return { rows: importPreview(state, data, projectId), token: sign("import", { projectId, expected, data }) };
    });
  });
  tx("commit-import", shape({ projectId: nullable(uuid), ...wanted, json: jsonText, token: hexDigest }), (state, arg, at) => {
    version(state, arg.expected);
    const data = parseImport(arg.json);
    verify("import", { projectId: arg.projectId, expected: arg.expected, data }, arg.token);
    return keepImport(state, data, arg.projectId, at);
  });
  rpc("export", input => {
    const { id, mode } = shape({ id: uuid, mode: oneOf("backup", "report", "task-evidence") })(input);
    return store.read(state => {
      const project = getProject(state, id);
      const createdAt = new Date().toISOString();
      if (mode === "report") return markdown(project);
      const data = mode === "backup" ? { schema: "nexus.command-center", version: 1, createdAt,
        project: portable(project) } : exportExchange(project, createdAt);
      boundedJson(data, MAX_IMPORT);
      return data;
    });
  });

  await tools.reload().catch(() => undefined);
  return async () => { releases.reverse().forEach(release => release()); await store.close(); };
}

