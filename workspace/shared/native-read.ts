import type { ChatRecord, GraphNode, PluginLearningData } from "learnharness-plugin-api";
import { digest } from "./atomic-store.ts";
import type { NativeSource } from "./skill-domain.ts";

const questionTools = new Set(["quiz", "ask", "explain", "probe", "recall"]);
const answerKinds = new Set(["quiz", "ask", "explain"]);

type Message = ChatRecord["messages"][number];
export type Excerpt = { id: string; type: NativeSource["type"]; activity: "answer" | "practice" | "message" | "context";
  text: string; at: string; fingerprint: string };

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function strings(items: unknown[]): string {
  return items.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).join("\n");
}

function contentText(input: unknown, spoken = false): string {
  if (typeof input === "string") return input;
  if (!Array.isArray(input)) return "";
  return strings(input.map((value: unknown) => {
    const part = object(value);
    if (part?.type === "text") return part.text;
    if (spoken && part?.type === "toolCall" && part.name === "send_to_user") return object(part.arguments)?.message;
  }));
}

function learnerResult(message: Extract<Message, { role: "toolResult" }>): string {
  if (message.isError) return "";
  const details = object(message.details);
  if (!details) return "";
  if (message.lhQuestionOccurrence && details.kind === "plugin-question" && Object.hasOwn(details, "answer")) {
    return JSON.stringify(details.answer);
  }
  if (!questionTools.has(message.toolName) || typeof details.kind !== "string" ||
      !answerKinds.has(details.kind) || details.dontKnow !== false || !Array.isArray(details.answers)) return "";
  const choices = details.answers.map((entry: unknown) => object(entry)?.label);
  return strings([details.text, details.other, ...choices, details.thinking ?? details.note]);
}

export function projectMessage(message: Message): Excerpt | null {
  let type: Excerpt["type"];
  let body: string;
  if (message.role === "user") {
    type = "learner-answer";
    body = contentText(message.content);
  } else if (message.role === "toolResult") {
    type = "learner-answer";
    body = learnerResult(message);
  } else if (message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted") {
    type = "teacher-feedback";
    body = contentText(message.content, true);
  } else if (message.role === "custom" && message.customType === "practice-thinking") {
    type = "practice-result";
    body = message.content;
  } else if (message.role === "custom" && message.customType === "plugin-problem-submission") {
    type = "practice-result";
    const details = object(message.details);
    body = details?.kind === "plugin-problem-submission" ? strings([details.thinking, JSON.stringify(details.submission)]) : "";
  } else return null;
  if (!body.trim() || !Number.isFinite(message.timestamp) || Math.abs(message.timestamp) > 8.64e15 || !message.id || message.id.length > 1000) return null;
  const activity = type === "teacher-feedback" ? "context" : type === "practice-result" ? "practice" :
    message.role === "toolResult" ? "answer" : "message";
  return { id: message.id, type, activity, text: body.trim().replaceAll("\0", "").slice(0, 1000),
    at: new Date(message.timestamp).toISOString(), fingerprint: digest([type, body, message.timestamp]) };
}

export function excerpts(session: ChatRecord, max: number): Excerpt[] {
  const list: Excerpt[] = [];
  for (let index = session.messages.length - 1; index >= 0 && list.length < max; index--) {
    const item = projectMessage(session.messages[index]);
    if (item) list.push(item);
  }
  return list;
}

export class NativeRead {
  private sessions = new Map<string, ChatRecord | null>();
  private nodes?: Map<string, GraphNode>;
  private messages = new Map<string, Map<string, Message>>();
  private readonly learning: PluginLearningData;

  constructor(learning: PluginLearningData) { this.learning = learning; }

  session(id: string): ChatRecord | null {
    if (!this.sessions.has(id)) this.sessions.set(id, this.learning.getSession(id));
    return this.sessions.get(id) ?? null;
  }

  propositions(): Map<string, GraphNode> {
    this.nodes ??= new Map(this.learning.graph().propositions.map(node => [node.id, node]));
    return this.nodes;
  }

  observe(source: NativeSource): string | null {
    if (source.sessionId) {
      const session = this.session(source.sessionId);
      if (!session) return null;
      if (!source.ref) return digest([session.id, session.updatedAt, source.type]);
      let index = this.messages.get(session.id);
      if (!index) {
        index = new Map(session.messages.map(message => [message.id, message]));
        this.messages.set(session.id, index);
      }
      const message = index.get(source.ref);
      const excerpt = message && projectMessage(message);
      return excerpt?.type === source.type ? excerpt.fingerprint : null;
    }
    if (source.graphNodeId) {
      const node = this.propositions().get(source.graphNodeId);
      return node ? digest([node.id, node.name, node.statement]) : null;
    }
    return null;
  }
}

export function learnerExcerpts(session: ChatRecord, max: number): Excerpt[] {
  return excerpts(session, 100).filter(item => item.type === "learner-answer" || item.type === "practice-result").slice(0, max);
}

export function checkedSource(read: NativeRead, raw: NativeSource): NativeSource {
  if (raw.sessionId && raw.graphNodeId) throw new Error("Choose a single native source");
  if (raw.type === "graph-context" && !raw.graphNodeId) throw new Error("A graph proposition is required");
  if (raw.graphNodeId && raw.type !== "graph-context") throw new Error("Graph propositions are learning context");
  if ((raw.type === "learner-answer" || raw.type === "practice-result" || raw.type === "teacher-feedback") && (!raw.sessionId || !raw.ref)) {
    throw new Error("Choose a saved message from a native session");
  }
  if (!raw.sessionId && !raw.graphNodeId) return { ...raw, fingerprint: null, freshness: "current" };
  const fingerprint = read.observe(raw);
  if (!fingerprint) throw new Error("The referenced native source is unavailable");
  if (raw.fingerprint && raw.fingerprint !== fingerprint) throw new Error("The native source changed. Reopen it before reviewing.");
  return { ...raw, fingerprint, freshness: "current" };
}

