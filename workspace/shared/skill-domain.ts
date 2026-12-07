import { array, bool, hexDigest, integer, nullable, oneOf, reject, shape, text, timestamp, unique, uuid } from "./validation.ts";
import type { Parsed, Parser } from "./validation.ts";

export const MAX_SKILLS = 1000;
export const MAX_IMPORT = 5 * 1024 * 1024;
export const MAX_TREES = 100;
export const short = text(500);
export const note = text(4000, 0);
export const opaque = text(500);
export const level = integer(0, 20);
export const rev = integer(1);
export const tags = array(text(100), 30);
export const rubric = array(short, 21, 1);
export const assurance = oneOf("self-reported", "ai-suggested", "user-confirmed", "independently-verified", "unknown");
export const evidenceType = oneOf("learner-answer", "practice-result", "observation", "external-artifact", "self-report", "teacher-feedback", "graph-context");
export const criterion = shape({ id: uuid, level, title: short, required: bool, oracle: note });
export const prerequisite = shape({ skillId: uuid, level, exception: note });
export const position = shape({ x: integer(-500000, 500000), y: integer(-500000, 500000) });
export const skill = shape({
  id: uuid, title: short, outcome: short, description: note, sources: array(short, 30), tags,
  criteria: array(criterion, 100, 1), prerequisites: array(prerequisite, MAX_SKILLS), target: nullable(level),
  archived: bool, priority: integer(-1000, 1000), position: nullable(position), rubricRevision: rev,
});
export const goal = shape({ title: short, goal: short, domain: note, language: text(100, 0), description: note, tags });
export const route = shape({ id: uuid, title: short, skills: array(uuid, MAX_SKILLS) });
export const design = shape({
  id: uuid, goal, archived: bool, rubric, skills: array(skill, MAX_SKILLS), routes: array(route, 100),
});
export const source = shape({
  type: evidenceType, sessionId: nullable(opaque), graphNodeId: nullable(opaque), ref: text(1000, 0),
  fingerprint: nullable(hexDigest), freshness: oneOf("current", "missing", "stale", "unverified"),
});
export const evidenceInput = shape({
  id: uuid, skillId: uuid, criterionId: nullable(uuid), source, observedAt: timestamp,
  fact: text(2000), method: short, reviewer: text(500, 0), limitations: note,
  assurance, decision: oneOf("candidate", "accepted", "not-applicable", "rejected", "revoked"),
  reason: note, rubricRevision: rev, result: note,
  origin: nullable(shape({ projectId: uuid, recordId: uuid, revision: integer(0), taskId: uuid })),
});
export const link = shape({
  skillId: uuid, sessionId: opaque, freshness: oneOf("current", "missing"), title: text(500, 0),
});
export const model = shape({ provider: opaque, id: opaque });
const achievementMode = oneOf("off", "local", "model");
export const settings = shape({
  language: oneOf("auto", "en", "ru"), defaultRubric: nullable(rubric), model: nullable(model),
  slot: nullable(oneOf("strong", "cheap", "vision")), maxCandidates: integer(1, 25), timeoutSeconds: integer(5, 120),
  autoCandidates: bool, milestones: bool,
  achievementMode: (input, path) => input === undefined ? "local" as const : achievementMode(input, path),
});
export const MAX_ACHIEVEMENTS = 3000;
const learnerActivity = oneOf("learner-answer", "practice-result");
const anchor = shape({ ref: text(1000), fingerprint: hexDigest, type: learnerActivity });
const achievement = shape({
  id: uuid, skillId: uuid, sessionId: opaque, criterionId: nullable(uuid), rubricRevision: rev,
  mode: oneOf("local", "model"),
  rule: oneOf("structured-response", "practice-work", "criterion-mention", "context"),
  title: text(300), description: text(1500, 0), source: array(anchor, 6, 1),
  state: oneOf("pending", "earned", "stale", "missing"), createdAt: timestamp, earnedAt: nullable(timestamp),
});
const achievementScan = shape({ skillId: uuid, sessionId: opaque, fingerprint: hexDigest });
function storedList<T>(parse: Parser<T>, max: number): Parser<T[]> {
  const many = array(parse, max);
  return (input, path) => input === undefined ? [] : many(input, path);
}
export const baseline = shape({ state: goal, revision: rev, at: timestamp, reason: short });
export const historyEntry = shape({
  at: timestamp, kind: oneOf("design", "evidence", "native", "exchange", "milestone", "layout", "achievement"), reason: note,
  details: array(text(4000), 2500), progress: shape({ confirmed: integer(0, MAX_SKILLS), targets: integer(0, MAX_SKILLS) }),
});
export const tree = shape({
  design, revision: rev, goals: array(baseline, 5000, 1), evidence: array(evidenceInput, 10000),
  links: array(link, 5000), history: array(historyEntry, 5000),
  achievements: storedList(achievement, MAX_ACHIEVEMENTS), achievementScans: storedList(achievementScan, 5000),
});
export const exchangeReceipt = shape({
  id: uuid, digest: hexDigest, contentDigest: hexDigest, projectId: uuid, revision: integer(0),
});

export type Design = Parsed<typeof design>;
export type Tree = Parsed<typeof tree>;
export type Skill = Parsed<typeof skill>;
export type Criterion = Parsed<typeof criterion>;
export type Evidence = Parsed<typeof evidenceInput>;
export type NativeSource = Parsed<typeof source>;
export type Settings = Parsed<typeof settings>;
export type Achievement = Parsed<typeof achievement>;
export type Change = { kind: "added" | "changed" | "removed"; entity: "goal" | "tree" | "rubric" | "skill" | "route"; label: string; before: unknown; after: unknown };
export type ExchangeReceipt = Parsed<typeof exchangeReceipt>;

export const defaultSettings: Settings = {
  language: "auto", defaultRubric: null, model: null, slot: null,
  maxCandidates: 10, timeoutSeconds: 45, autoCandidates: false, milestones: false, achievementMode: "local",
};

export function topological(data: Design): Skill[] {
  const byId = new Map(data.skills.map(item => [item.id, item]));
  const marks = new Map<string, 1 | 2>();
  const result: Skill[] = [];
  function visit(item: Skill) {
    if (marks.get(item.id) === 2) return;
    if (marks.get(item.id) === 1) reject("$.skills", "dependency cycle at " + item.title);
    marks.set(item.id, 1);
    for (const edge of item.prerequisites) {
      const parent = byId.get(edge.skillId);
      if (!parent || parent.id === item.id) reject("$.skills", "missing or self prerequisite at " + item.title);
      visit(parent);
    }
    marks.set(item.id, 2);
    result.push(item);
  }
  for (const item of data.skills) visit(item);
  return result;
}

export function validateDesign(input: unknown): Design {
  const data = design(input);
  unique(data.skills, item => item.id, "$.skills");
  unique(data.routes, item => item.id, "$.routes");
  unique(data.rubric, item => item.trim().normalize("NFC").toLowerCase(), "$.rubric");
  const idSet = new Set(data.skills.map(item => item.id));
  for (const item of data.skills) {
    unique(item.criteria, c => c.id, "$.skills.criteria");
    unique(item.prerequisites, p => p.skillId, "$.skills.prerequisites");
    if (item.target !== null && item.target >= data.rubric.length) reject("$.skills.target", "target outside rubric");
    if (item.criteria.some(c => c.level >= data.rubric.length) || item.prerequisites.some(p => p.level >= data.rubric.length)) {
      reject("$.skills", "criterion or prerequisite level outside rubric");
    }
    for (const [index] of data.rubric.entries()) {
      if (!item.criteria.some(c => c.level === index && c.required)) reject("$.skills.criteria", item.title + " requires a criterion at level " + index);
    }
  }
  for (const item of data.routes) {
    unique(item.skills, id => id, "$.routes.skills");
    if (item.skills.some(id => !idSet.has(id))) reject("$.routes.skills", "unknown skill");
  }
  topological(data);
  return data;
}

export function equivalent(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function normalizeDesign(input: unknown, previous?: Design): Design {
  const next = validateDesign(input);
  const old = new Map(previous?.skills.map(item => [item.id, item]));
  for (const item of next.skills) {
    const prior = old.get(item.id);
    const canonicalCriteria = (entries: Criterion[]) => [...entries].sort((a, b) => a.id.localeCompare(b.id));
    const unchanged = prior && equivalent(canonicalCriteria(prior.criteria), canonicalCriteria(item.criteria))
      && equivalent(previous?.rubric, next.rubric) && prior.outcome === item.outcome;
    item.rubricRevision = prior ? prior.rubricRevision + Number(!unchanged) : 1;
  }
  return next;
}

export function designDiff(previous: Design | undefined, next: Design | undefined): Change[] {
  const changes: Change[] = [];
  function compare(entity: Change["entity"], label: string, before: unknown, after: unknown) {
    if (equivalent(before, after)) return;
    changes.push({ kind: before === null ? "added" : after === null ? "removed" : "changed", entity, label, before, after });
  }
  const title = next?.goal.title ?? previous?.goal.title ?? "";
  compare("goal", title, previous?.goal ?? null, next?.goal ?? null);
  compare("rubric", title, previous?.rubric ?? null, next?.rubric ?? null);
  compare("tree", title, previous ? { archived: previous.archived } : null, next ? { archived: next.archived } : null);
  for (const entity of ["skill", "route"] as const) {
    const key = entity === "skill" ? "skills" : "routes";
    const old = new Map(previous?.[key].map(item => [item.id, item]));
    const current = new Map(next?.[key].map(item => [item.id, item]));
    for (const id of new Set([...old.keys(), ...current.keys()])) {
      const before = old.get(id);
      const after = current.get(id);
      compare(entity, (after ?? before)?.title ?? id, before ?? null, after ?? null);
    }
  }
  return changes;
}

export function learningOnly(item: Evidence): boolean {
  return item.source.type === "teacher-feedback" || item.source.type === "graph-context";
}

export function sourceKey(item: Evidence): string {
  const { type, sessionId, graphNodeId, ref } = item.source;
  if (sessionId) return JSON.stringify(["session", sessionId, ref]);
  if (graphNodeId) return JSON.stringify(["graph", graphNodeId]);
  if (ref) return JSON.stringify([type, ref.trim()]);
  return JSON.stringify([type, item.fact.trim(), item.method.trim()]);
}

export function validateEvidence(item: Evidence, owner: Skill): void {
  if (item.origin && item.assurance === "independently-verified") reject("$.evidence.assurance", "imported task data is ineligible for independent verification");
  if (item.criterionId && !owner.criteria.some(c => c.id === item.criterionId)) reject("$.evidence.criterionId", "unknown criterion");
  if (item.rubricRevision !== owner.rubricRevision) reject("$.evidence.rubricRevision", "the rubric has changed");
  if ((item.decision === "not-applicable" || item.decision === "revoked" || item.decision === "rejected") && !item.reason.trim()) {
    reject("$.evidence.reason", "a reason is required");
  }
  if (item.decision !== "accepted") return;
  const src = item.source;
  if (!item.criterionId && !learningOnly(item)) reject("$.evidence.criterionId", "accepted evidence requires a criterion");
  if (src.type === "external-artifact" && !src.ref.trim()) reject("$.evidence.source", "external reference required");
  if (src.sessionId && src.graphNodeId) reject("$.evidence.source", "choose a single native source");
  if ((src.type === "graph-context") !== Boolean(src.graphNodeId)) reject("$.evidence.source", "graph evidence requires a proposition");
  if (["learner-answer", "practice-result", "teacher-feedback"].includes(src.type) && (!src.sessionId || !src.ref)) {
    reject("$.evidence.source", "native evidence requires a saved message reference");
  }
  if ((src.sessionId || src.graphNodeId) && src.freshness === "current" && !src.fingerprint) {
    reject("$.evidence.source", "native evidence requires a source fingerprint");
  }
  if (item.assurance === "ai-suggested" || item.assurance === "unknown") reject("$.evidence.assurance", "review the candidate before accepting");
  if (item.assurance !== "self-reported" && !item.reviewer.trim()) reject("$.evidence.reviewer", "reviewer required");
  if (item.assurance === "independently-verified") {
    const c = owner.criteria.find(entry => entry.id === item.criterionId);
    if (!c?.oracle.trim() || !item.result.trim() || learningOnly(item) ||
      item.source.type === "self-report" || item.source.freshness !== "current") {
      reject("$.evidence", "independent verification requires an observed result, an objective criterion oracle and a current source");
    }
  }
}

export function assess(state: Tree) {
  const bySkill = new Map<string, Evidence[]>();
  for (const item of state.evidence) {
    const group = bySkill.get(item.skillId) ?? [];
    group.push(item);
    bySkill.set(item.skillId, group);
  }
  const results = new Map<string, {
    confirmed: number | null; verified: number | null; selfReported: number | null;
    available: boolean; review: boolean; confirmedTarget: boolean;
    blockers: string[]; assurance: Evidence["assurance"]; satisfied: string[];
  }>();
  let confirmed = 0;
  let targets = 0;
  const byId = new Map(state.design.skills.map(item => [item.id, item]));
  for (const item of topological(state.design)) {
    const items = bySkill.get(item.id) ?? [];
    const claims = new Map<string, number>();
    const selfClaims = new Set<string>();
    const dedupe = new Set<string>();
    for (const entry of items) {
      if (entry.decision !== "accepted" || entry.rubricRevision !== item.rubricRevision ||
          entry.source.freshness !== "current" || learningOnly(entry) || !entry.criterionId) continue;
      const rank = entry.assurance === "independently-verified" ? 3 :
        entry.assurance === "user-confirmed" && entry.source.type !== "self-report" ? 2 :
        entry.assurance === "self-reported" || (entry.assurance === "user-confirmed" && entry.source.type === "self-report") ? 1 : 0;
      const key = JSON.stringify([entry.criterionId, sourceKey(entry), rank]);
      if (dedupe.has(key)) continue;
      dedupe.add(key);
      if (rank === 1) selfClaims.add(entry.criterionId);
      if (rank >= 2) claims.set(entry.criterionId, Math.max(claims.get(entry.criterionId) ?? 0, rank));
    }
    const contiguous = (satisfied: (id: string) => boolean): number | null => {
      let highest: number | null = null;
      for (const [index] of state.design.rubric.entries()) {
        const required = item.criteria.filter(c => c.level === index && c.required);
        if (!required.length || required.some(c => !satisfied(c.id))) break;
        highest = index;
      }
      return highest;
    };
    const manual = contiguous(id => claims.has(id));
    const verified = contiguous(id => claims.get(id) === 3);
    const selfReported = contiguous(id => selfClaims.has(id));
    const blockers = item.prerequisites.filter(p => !p.exception.trim() && !byId.get(p.skillId)?.archived &&
      (results.get(p.skillId)?.confirmed ?? -1) < p.level).map(p => p.skillId);
    const review = items.some(e => e.decision === "candidate" || (e.decision === "accepted" &&
      (e.rubricRevision !== item.rubricRevision || e.source.freshness !== "current")));
    const counted = !state.design.archived && !item.archived && item.target !== null;
    const confirmedTarget = item.target !== null && manual !== null && manual >= item.target;
    if (counted) {
      targets++;
      if (confirmedTarget) confirmed++;
    }
    results.set(item.id, {
      confirmed: manual, verified, selfReported, review, confirmedTarget,
      available: !state.design.archived && !item.archived && !blockers.length, blockers,
      assurance: manual !== null ? (verified === manual ? "independently-verified" : "user-confirmed") :
        selfReported !== null ? "self-reported" : items.some(e => e.decision === "candidate" && e.assurance === "ai-suggested") ? "ai-suggested" : "unknown",
      satisfied: [...claims.keys()],
    });
  }
  const next = state.design.skills.filter(item => {
    const result = results.get(item.id);
    return result?.available && !result.confirmedTarget;
  }).sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
  return { results, progress: { confirmed, targets }, next };
}

export function checkTree(input: unknown): Tree {
  const state = tree(input);
  validateDesign(state.design);
  unique(state.evidence, item => item.id, "$.evidence");
  unique(state.links, item => JSON.stringify([item.skillId, item.sessionId]), "$.links");
  unique(state.achievements, item => item.id, "$.achievements");
  unique(state.achievementScans, item => JSON.stringify([item.skillId, item.sessionId]), "$.achievementScans");
  const skills = new Map(state.design.skills.map(item => [item.id, item]));
  if (state.links.some(item => !skills.has(item.skillId))) reject("$.links", "unknown skill");
  for (const item of state.evidence) {
    const owner = skills.get(item.skillId);
    if (!owner || item.rubricRevision > owner.rubricRevision) reject("$.evidence", "unknown skill or invalid rubric revision");
    if (item.rubricRevision === owner.rubricRevision && item.decision === "accepted" && item.source.freshness === "current") validateEvidence(item, owner);
  }
  for (const item of state.achievements) {
    const owner = skills.get(item.skillId);
    if (!owner || item.rubricRevision > owner.rubricRevision || (item.state === "earned" && !item.earnedAt) ||
        (item.state === "pending" && item.earnedAt)) reject("$.achievements", "invalid skill reference or completion");
    unique(item.source, anchor => anchor.ref, "$.achievements.source");
  }
  if (!equivalent(state.goals.at(-1)?.state, state.design.goal) ||
      state.goals.some((entry, index) => entry.revision !== index + 1)) reject("$.goals", "invalid goal revision chain");
  return state;
}

export function addHistory(state: Tree, entry: Omit<Parsed<typeof historyEntry>, "progress">): void {
  state.history.push({ ...entry, progress: assess(state).progress });
  if (state.history.length > 5000) state.history.shift();
}

