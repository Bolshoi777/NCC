import { AtomicStore, requestReceipt } from "../../shared/atomic-store.ts";
import { checkedProject, centerSettings, defaultCenterSettings, MAX_PROJECTS } from "../../shared/command-domain.ts";
import { array, integer, nullable, reject, shape, timestamp, unique, uuid } from "../../shared/validation.ts";
import type { Parsed } from "../../shared/validation.ts";

const common = {
  revision: integer(0), createdAt: timestamp, updatedAt: timestamp,
  activeId: nullable(uuid), projects: array(checkedProject, MAX_PROJECTS), deleted: array(uuid, 10000),
};
const old = shape({ version: integer(0, 0), ...common });
const current = shape({ version: integer(1, 1), ...common, settings: centerSettings, requests: array(requestReceipt, 512) });
export type State = Parsed<typeof current>;

function check(input: unknown): State {
  const snapshot = current(input);
  unique(snapshot.projects, item => item.id, "$.projects");
  unique(snapshot.requests, item => item.id, "$.requests");
  unique(snapshot.deleted, id => id, "$.deleted");
  unique(snapshot.projects.flatMap(item => item.boardAccess), grant => grant.sessionId, "$.boardAccess");
  const live = new Set(snapshot.projects.map(item => item.id));
  if ((snapshot.activeId && !live.has(snapshot.activeId)) || snapshot.deleted.some(id => live.has(id))) {
    reject("$.projects", "invalid project references");
  }
  return snapshot;
}

export class CommandStore extends AtomicStore<State> {
  constructor(dataDirectory: string, signal: AbortSignal) {
    super(dataDirectory, signal, {
      check,
      migrate: input => check({ ...old(input), version: 1, settings: defaultCenterSettings, requests: [] }),
      create: now => ({ version: 1, createdAt: now, updatedAt: now, revision: 0,
        activeId: null, projects: [], deleted: [], settings: structuredClone(defaultCenterSettings), requests: [] }),
    });
  }
}

