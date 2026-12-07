import { array, decodeJson, integer, nullable, oneOf, optional, reject, shape, text, timestamp, unique, uuid } from "./validation.ts";
import type { Parsed } from "./validation.ts";
import { assurance, checkTree, evidenceType, level, MAX_IMPORT, opaque, rev } from "./skill-domain.ts";

const common = {
  schema: oneOf("nexus.exchange"), version: integer(1, 1), exportId: uuid, createdAt: timestamp,
  sourceProjectId: uuid, sourceRevision: integer(0),
};

export const projectionRecord = shape({
  id: uuid, title: text(1000), targetLevel: level, currentLevel: nullable(level),
  status: oneOf("active", "archived", "review-required"), assurance, prereqIds: array(uuid, 1000), rubricRevision: rev,
});

const taskType = oneOf("learner-answer", "practice-result", "observation", "external-artifact", "self-report", "teacher-feedback") satisfies typeof evidenceType;
const taskRecord = shape({
  id: uuid, taskId: uuid, skillId: uuid, criterionId: nullable(uuid), summary: text(1000), evidenceType: taskType,
  sessionId: nullable(opaque), sourceRef: optional(text(1000, 0)), observedAt: timestamp, assurance,
  status: oneOf("candidate"),
});

const taskExchange = shape({ ...common, kind: oneOf("task-evidence"), sourcePlugin: oneOf("nexus-command-center"), records: array(taskRecord, 5000) });
const skillExchange = shape({ ...common, kind: oneOf("skill-projection"), sourcePlugin: oneOf("nexus-skill-tree"), records: array(projectionRecord, 1000) });
const backup = shape({
  schema: oneOf("nexus.skill-tree"), version: integer(1, 1), createdAt: timestamp, tree: checkTree,
});

export type TaskExchange = Parsed<typeof taskExchange>;
export type SkillExchange = Parsed<typeof skillExchange>;
export type Backup = Parsed<typeof backup>;

export function parseTransfer(json: unknown): Backup | TaskExchange | SkillExchange {
  const value = decodeJson(json, MAX_IMPORT);
  if (!value || typeof value !== "object") reject("$", "missing exchange envelope");
  if ("schema" in value && value.schema === "nexus.skill-tree") return backup(value);
  if ("kind" in value && value.kind === "skill-projection") {
    const data = skillExchange(value);
    unique(data.records, item => item.id, "$.records");
    const idSet = new Set(data.records.map(item => item.id));
    for (const item of data.records) {
      unique(item.prereqIds, id => id, "$.records.prereqIds");
      if (item.prereqIds.includes(item.id)) reject("$.records.prereqIds", "self prerequisite");
      // A projection may omit non-target parents, but must be acyclic for its included IDs.
    }
    const graph = new Map(data.records.map(item => [item.id, item.prereqIds.filter(id => idSet.has(id))]));
    const active = new Set<string>();
    const visited = new Set<string>();
    function visit(id: string) {
      if (visited.has(id)) return;
      if (active.has(id)) reject("$.records.prereqIds", "dependency cycle");
      active.add(id);
      for (const parent of graph.get(id) ?? []) visit(parent);
      active.delete(id);
      visited.add(id);
    }
    for (const id of idSet) visit(id);
    return data;
  }
  const data = taskExchange(value);
  unique(data.records, item => item.id, "$.records");
  return data;
}

