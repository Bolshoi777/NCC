import type { PluginFrontendContext } from "learnharness-plugin-api";
import { assessProject, currentPlan, defaultCenterSettings, states, taskIndex } from "../../shared/command-domain.ts";
import type { Claim, Project, Task, TaskStatus } from "../../shared/command-domain.ts";
import { area, button, check, collapsible, compactId, el, field, form, line, lines, muted, number,
  openDialog, outline, row, select, showError, skillName, status } from "../../shared/dom.ts";
import type { Dialog } from "../../shared/dom.ts";
import { claimEditor, commit, formatDue, goalEditor, journalEditor, moveEditor, planPreview, taskEditor } from "./forms.ts";
import type { Client, Snapshot } from "./forms.ts";
import { aiEvidence, aiPlan, browse, claimCard, exchange, handoff, inspect, modelControl } from "./integration-ui.ts";
import { translate } from "./i18n.ts";
import type { Key } from "./i18n.ts";

type Mode = "board" | "list" | "timeline" | "queue";
type DetailMode = "overview" | "evidence" | "sessions" | "journal";
type Assessed = ReturnType<typeof assessProject>;
const workflow = new Set<TaskStatus>(["backlog", "ready", "in_progress", "review", "done"]);
const viewId = "command-center";
const eventTypes = new Set(["turn-settled", "record-changed", "chats-changed", "activity-changed", "compaction-changed", "sources-changed"]);

class View implements Client {
  readonly root = el("main", { className: "nexus cc-view" });
  readonly signal: AbortSignal;
  readonly ctx: PluginFrontendContext;
  private readonly lifetime = new AbortController();
  private current?: Snapshot;
  private readonly notice = el("div", { className: "cc-notice" });
  private content = el("div");
  private workspace = el("div");
  private details = el("aside");
  private release: (() => void)[] = [];
  private loading = 0;
  private refresh?: ReturnType<typeof setTimeout>;
  private sourceRefresh?: ReturnType<typeof setTimeout>;
  private reconciling = false;
  private reconcileAgain = false;
  private candidates: Claim[] = [];
  private overview = false;
  private selected: string | null = null;
  private detailMode: DetailMode = "overview";
  private boardOffset = 0;
  private detailOffset = 0;
  private extraLanes = false;
  private mode: Mode = "board";
  private query = "";
  private projectQuery = "";
  private filter = "all";
  private group = "";
  private order = "priority";
  private showArchived = true;
  private page = 0;
  private historyPage = 0;
  private reviewPage = 0;
  private boardCount = 40;
  private requests = new Map<string, string>();

  constructor(ctx: PluginFrontendContext, lifetime: AbortSignal) {
    this.ctx = ctx;
    this.signal = AbortSignal.any([lifetime, this.lifetime.signal]);
  }
  get t() { return translate(this.current?.settings.language ?? "auto"); }
  data(): Snapshot {
    if (!this.current) throw new Error(this.t("loading"));
    return this.current;
  }
  mount(container: HTMLElement) {
    container.append(this.root);
    this.root.append(status(this.t("loading")));
    this.root.addEventListener("pointerdown", event => {
      if (!(event.target instanceof Element)) return;
      const owner = event.target.closest("details.cc-popover");
      for (const menu of this.root.querySelectorAll<HTMLDetailsElement>("details.cc-popover[open]")) {
        if (menu !== owner) menu.open = false;
      }
    }, { signal: this.signal });
    this.root.addEventListener("keydown", event => {
      if (event.key !== "Escape" || !(event.target instanceof Element)) return;
      const menu = event.target.closest<HTMLDetailsElement>("details.cc-popover[open]");
      if (menu) {
        event.preventDefault();
        event.stopPropagation();
        menu.open = false;
        menu.querySelector("summary")?.focus();
      } else if (this.details.contains(event.target) && this.selected) {
        event.preventDefault();
        event.stopPropagation();
        this.closeTask();
      }
    }, { signal: this.signal });
    this.release.push(
      this.ctx.onAppEvent(event => { if (eventTypes.has(event.type)) this.scheduleReconcile(); }),
      this.ctx.onResync(() => { void this.load(true); }),
      this.ctx.onNotification(event => {
        if (event.topic !== "changed") return;
        clearTimeout(this.refresh);
        this.refresh = setTimeout(() => { void this.load(); }, 100);
      }));
    const stop = () => {
      if (this.lifetime.signal.aborted) return;
      this.lifetime.abort();
      clearTimeout(this.refresh);
      clearTimeout(this.sourceRefresh);
      this.release.splice(0).forEach(release => release());
      this.root.remove();
    };
    this.signal.addEventListener("abort", stop, { once: true });
    if (this.signal.aborted) stop();
    else void this.load(true);
    return stop;
  }
  private async load(native = false) {
    if (this.signal.aborted) return;
    const generation = ++this.loading;
    try {
      const current = await this.ctx.call<Snapshot>("snapshot", { projectId: null });
      if (this.signal.aborted || generation !== this.loading) return;
      const before = this.current?.project?.id;
      const after = current.project?.id;
      if (before !== after) {
        this.selected = null;
        this.detailMode = "overview";
        this.boardOffset = this.detailOffset = 0;
        this.extraLanes = false;
        this.overview = !after;
        this.query = this.group = "";
        this.filter = "all";
        this.page = this.historyPage = this.reviewPage = 0;
        this.boardCount = 40;
        this.candidates = [];
      }
      const changed = !this.current || current.revision !== this.current.revision || before !== after;
      this.current = current;
      if (changed) this.render(before === after);
      if (native || before !== after) this.scheduleReconcile();
    } catch (error) {
      if (this.signal.aborted || generation !== this.loading) return;
      const feedback = row(status(showError(error, this.t), true), button(this.t("retry"), () => this.load(true)));
      if (this.current) this.notice.replaceChildren(feedback);
      else this.root.replaceChildren(feedback);
    }
  }
  private scheduleReconcile() {
    if (!this.current?.project || this.signal.aborted) return;
    clearTimeout(this.sourceRefresh);
    this.sourceRefresh = setTimeout(() => { void this.reconcile(); }, 160);
  }
  private async reconcile(explicit = false) {
    const id = this.current?.project?.id;
    if (!id || this.signal.aborted) return;
    if (this.reconciling) { this.reconcileAgain = true; return; }
    this.reconciling = true;
    if (explicit) this.notice.replaceChildren(status(this.t("loading")));
    try {
      const reply = await this.ctx.call<{ revision: number; candidates: Claim[] }>("reconcile", { projectId: id });
      if (this.signal.aborted || this.current?.project?.id !== id) return;
      const next = this.current.settings.autoCandidates ? [] : reply.candidates;
      const stable = (items: Claim[]) => JSON.stringify(items.map(({ id: _id, ...value }) => value));
      const changed = stable(next) !== stable(this.candidates);
      this.candidates = next;
      if (reply.revision !== this.current.revision) await this.load();
      else if (changed && this.mode === "queue" && !this.overview) this.renderContent();
      if (explicit && !this.signal.aborted) this.notice.replaceChildren(status(this.t("saved")));
    } catch (error) {
      if (!this.signal.aborted) this.notice.replaceChildren(row(status(showError(error, this.t), true), button(this.t("refreshSources"), () => this.reconcile(true))));
    } finally {
      this.reconciling = false;
      if (this.reconcileAgain) { this.reconcileAgain = false; this.scheduleReconcile(); }
    }
  }
  async write(operation: string, value: unknown, expected: number) {
    this.signal.throwIfAborted();
    const key = JSON.stringify([operation, value, expected]);
    const requestId = this.requests.get(key) ?? crypto.randomUUID();
    this.requests.set(key, requestId);
    if (this.requests.size > 12) this.requests.delete(this.requests.keys().next().value!);
    await this.ctx.call(operation, { expected, body: value, requestId });
    this.requests.delete(key);
    if (!this.signal.aborted) await this.load(["link", "evidence", "keep-analysis", "commit-import", "commit-plan"].includes(operation));
  }
  private async act(operation: string, data: unknown) {
    this.notice.replaceChildren(status(this.t("saving")));
    try {
      await this.write(operation, data, this.data().revision);
      if (!this.signal.aborted) this.notice.replaceChildren(status(this.t("saved")));
    } catch (error) {
      if (!this.signal.aborted) this.notice.replaceChildren(row(status(showError(error, this.t), true), button(this.t("retry"), () => this.load(true))));
    }
  }
  private modal(label: Key, fill: (dialog: Dialog) => void) {
    return openDialog(this.ctx, this.signal, this.t, this.t(label), fill, "cc-dialog");
  }
  selectTask(id: string) {
    if (this.selected !== id) {
      this.detailMode = "overview";
      this.detailOffset = 0;
    }
    this.selected = id;
    const project = this.current?.project;
    if (project && !this.overview && (this.mode === "board" || this.mode === "list")) {
      for (const control of this.content.querySelectorAll<HTMLButtonElement>("[data-task]")) control.setAttribute("aria-pressed", String(control.dataset.task === id));
      this.drawDetails(project);
      this.details.querySelector<HTMLElement>(".cc-detail-title")?.focus();
    }
  }
  private rememberScroll() {
    const board = this.content.querySelector<HTMLElement>(".cc-board");
    if (board && Number.isFinite(board.scrollLeft)) this.boardOffset = board.scrollLeft;
    if (this.selected && Number.isFinite(this.details.scrollTop)) this.detailOffset = this.details.scrollTop;
  }
  private closeTask() {
    const former = this.selected;
    this.selected = null;
    this.detailMode = "overview";
    this.detailOffset = 0;
    this.details.hidden = true;
    this.details.replaceChildren();
    this.workspace.classList.remove("cc-has-detail");
    const buttons = [...this.content.querySelectorAll<HTMLButtonElement>("[data-task]")];
    for (const control of buttons) control.setAttribute("aria-pressed", "false");
    (buttons.find(control => control.dataset.task === former) ?? this.root.querySelector<HTMLElement>("[data-focus=task-search]"))
      ?.focus({ preventScroll: true });
  }
  private setProject(id: string) {
    this.overview = !id;
    if (id === this.current?.activeId) this.render();
    else void this.act("select", { projectId: id || null });
  }
  private projectAction(project: Project, action: "archive" | "restore" | "deleteProject") {
    const { t } = this;
    const expected = this.data().revision;
    const remove = action === "deleteProject";
    this.modal(action, dialog => {
      const value = line("", 500, true);
      dialog.body.append(form(t, dialog, t(action), () => commit(this, dialog, remove ? "delete-project" : "project-archive",
        remove ? { projectId: project.id, title: value.value.trim() } : { projectId: project.id, archived: action === "archive", reason: value.value.trim() }, expected),
      muted(currentPlan(project).goal.title), field(t(remove ? "title" : "reason"), value)));
    });
  }
  private addSkill(project: Project) {
    const t = this.t;
    const revision = this.data().revision;
    this.modal("addSkill", dialog => {
      const id = crypto.randomUUID();
      const title = line("", 500, true);
      dialog.body.append(form(t, dialog, t("save"), () => commit(this, dialog, "local-skill", { projectId: project.id, id, title: title.value.trim() }, revision),
      field(t("title"), title)));
    });
  }
  private boardAccess(project: Project) {
    const { t } = this;
    const expected = this.data().revision;
    this.modal("boardAccess", dialog => {
      const manager = () => {
        const rows = project.boardAccess.map(item => el("div", { className: "nx-subpanel" },
          el("strong", { text: item.title }), muted(t("allowedChat") + " · " + item.sessionId),
          row(button(t("openSession"), () => { dialog.close(); this.ctx.app.openSession(item.sessionId); }),
            button(t("revokeChat"), () => commit(this, dialog, "board-access", {
              projectId: project.id, sessionId: item.sessionId, grant: false,
            }, expected)))));
        dialog.body.replaceChildren(muted(t("chatScope")), ...rows,
          row(project.archived ? null : button(t("grantChat"), choose, "nx-primary"), button(t("cancel"), () => dialog.close())));
      };
      const choose = () => {
        browse(this, dialog, false, item => {
          dialog.body.replaceChildren(muted(t("chatScope")), el("strong", { text: item.title || item.id }),
            row(button(t("allowChat"), () => commit(this, dialog, "board-access", {
              projectId: project.id, sessionId: item.id, grant: true,
            }, expected), "nx-primary"), button(t("back"), choose)));
        });
        dialog.body.append(row(button(t("back"), manager)));
      };
      manager();
    });
  }
  private authorizeCompletion(project: Project, task: Task) {
    const { t } = this;
    const expected = this.data().revision;
    this.modal("approveAICompletion", dialog => {
      const ready = assessProject(project).tasks.get(task.id)!;
      const choices = project.boardAccess.map(item => [item.sessionId, item.title + " · " + compactId(item.sessionId)] as const);
      const session = select(choices);
      const confirm = check(false);
      confirm.required = true;
      const existing = project.completionApprovals.filter(item => item.taskId === task.id);
      const controls = existing.map(item => row(muted(t("aiCompletionActive") + " · " +
        (project.boardAccess.find(grant => grant.sessionId === item.sessionId)?.title || item.sessionId)),
      button(t("aiCompletionRevoked"), () => commit(this, dialog, "completion-approval",
        { projectId: project.id, taskId: task.id, sessionId: item.sessionId, grant: false }, expected))));
      const eligible = ready.runnable && ready.status === "review" && !ready.blockers.length && !ready.missing.length && ready.proof > 0;
      dialog.body.replaceChildren(muted(task.title), ...controls,
        eligible ? form(t, dialog, t("save"), () => commit(this, dialog, "completion-approval",
          { projectId: project.id, taskId: task.id, sessionId: session.value, grant: true }, expected),
        field(t("allowedChat"), session), field(t("aiCompletion"), confirm)) : muted(t("noAccepted")));
    });
  }
  private link(project: Project, task: Task) {
    const expected = this.data().revision;
    this.modal("linkSession", dialog => browse(this, dialog, false, item => commit(this, dialog, "link",
      { projectId: project.id, taskId: task.id, sessionId: item.id, action: "add" }, expected)));
  }
  private graph(project: Project, task: Task) {
    this.modal("browseGraph", dialog => browse(this, dialog, true, item => {
      dialog.close();
      this.modal("addEvidence", next => claimEditor(this, next, project, task, undefined, {
        source: { type: "graph-context", sessionId: null, graphNodeId: item.id, ref: "", fingerprint: null, freshness: "unverified" },
        fact: item.description || item.title, observedAt: new Date().toISOString(), criterionId: null,
      }));
    }));
  }
  private session(project: Project, task: Task, id: string, existing?: Claim) {
    const { t } = this;
    const editable = !project.archived && project.runtime.find(item => item.taskId === task.id)?.status !== "archived";
    this.modal("inspect", dialog => {
      const actions = [button(t("openSession"), () => this.ctx.app.openSession(id))];
      if (editable) actions.push(button(t("aiEvidence"), () => { dialog.close(); this.modal("aiEvidence", next => aiEvidence(this, next, project, task, id)); }));
      void inspect(this, dialog, id, item => {
        dialog.close();
        const previous = existing?.source.ref === item.id ? existing : undefined;
        this.modal(previous ? "reviewEvidence" : "addEvidence", next => claimEditor(this, next, project, task, previous,
          { source: { type: item.type, sessionId: id, graphNodeId: null, ref: item.id, fingerprint: item.fingerprint, freshness: "current" },
            fact: item.text, observedAt: item.at, criterionId: previous?.criterionId ?? null }));
      }, actions, editable);
    });
  }
  private claim(project: Project, task: Task, item: Claim, local = false) {
    const { t } = this;
    const live = project.runtime.find(row => row.taskId === task.id);
    const editable = !project.archived && item.decision !== "revoked" && item.decision !== "rejected";
    const controls = row(editable ? button(t("reviewEvidence"), () => this.modal("reviewEvidence", dialog =>
      claimEditor(this, dialog, project, task, local ? undefined : item,
        local ? { source: item.source, fact: item.fact, observedAt: item.observedAt, criterionId: item.criterionId } : undefined))) : null,
    item.source.sessionId && item.source.freshness !== "missing" ? button(t("inspect"), () => this.session(project, task, item.source.sessionId!, local ? undefined : item)) : null);
    return el("div", {}, item.assessmentRevision !== live?.assessmentRevision ? muted(t("changedCriteria")) : null, claimCard(this, task, item, controls));
  }

  private render(keepScroll = true) {
    const t = this.t;
    const { project, projects } = this.data();
    if (keepScroll) this.rememberScroll();
    const focused = document.activeElement?.getAttribute("data-focus");
    const selection = document.activeElement instanceof HTMLInputElement && document.activeElement.type === "search"
      ? document.activeElement.selectionStart : null;
    const open = keepScroll ? [...this.root.querySelectorAll<HTMLDetailsElement>("details.cc-popover[open]")].map(menu => menu.dataset.popover) : [];
    this.root.replaceChildren(this.notice);
    if (!project || this.overview) {
      this.root.append(el("header", { className: "cc-project-head" },
        el("h2", { text: t("projects") }),
        el("div", { className: "cc-head-actions" }, button(t("newProject"), () => this.modal("newProject", d => goalEditor(this, d)), "nx-primary"),
          this.popover("project", t("projectMenu"), "⋯",
            button(t("aiPlan"), () => this.modal("aiPlan", d => aiPlan(this, d))),
            button(t("transfer"), () => this.modal("transfer", d => exchange(this, d))),
            button(t("settings"), () => this.ctx.app.openSettings())))), this.projectOverview());
    } else this.renderProject(project, projects);
    for (const menu of this.root.querySelectorAll<HTMLDetailsElement>("details.cc-popover")) {
      if (open.includes(menu.dataset.popover)) menu.open = true;
    }
    if (focused) {
      const control = [...this.root.querySelectorAll<HTMLElement>("[data-focus]")].find(node => node.dataset.focus === focused);
      control?.focus({ preventScroll: true });
      if (selection !== null && control instanceof HTMLInputElement) control.setSelectionRange(selection, selection);
    }
  }
  private popover(id: string, label: string, glyph: string, ...actions: (HTMLElement | null)[]) {
    const trigger = el("summary", { className: "cc-popover-trigger" });
    const icon = el("span", { className: "cc-popover-icon", text: glyph });
    icon.setAttribute("aria-hidden", "true");
    trigger.append(icon, el("span", { text: label }));
    trigger.dataset.focus = id + "-menu";
    const panel = el("div", { className: "cc-popover-panel" }, ...actions);
    const menu = el("details", { className: "cc-popover" }, trigger, panel);
    menu.dataset.popover = id;
    if (id === "project") panel.addEventListener("click", event => {
      if (event.target instanceof Element && event.target.closest("button")) menu.open = false;
    });
    return menu;
  }
  private projectOverview() {
    const { t } = this;
    const search = line(this.projectQuery, 300);
    search.type = "search";
    search.dataset.focus = "project-search";
    const archived = check(this.showArchived);
    const list = el("div", { className: "cc-projects" });
    function fill(view: View) {
      const query = search.value.toLowerCase().trim();
      const items = view.data().projects.filter(item => (!item.archived || archived.checked) && item.title.toLowerCase().includes(query));
      list.replaceChildren(...(items.length ? items.map(item => el("article", { className: "nx-subpanel cc-project-card" },
        el("h3", { text: item.title }), muted(item.progress.total ? String(item.progress.done) + " / " + item.progress.total : t("noData")),
        item.archived ? muted(t("archived")) : null,
        row(button(t("openProject") + " · " + item.title, () => view.setProject(item.id))))) : [muted(t("noProject"))]));
    }
    search.oninput = () => { this.projectQuery = search.value; fill(this); };
    archived.onchange = () => { this.showArchived = archived.checked; fill(this); };
    fill(this);
    return el("section", { className: "nx-section" }, row(field(t("search"), search), field(t("archived"), archived)), list);
  }
  private metrics(project: Project) {
    const { t } = this;
    const assessed = assessProject(project);
    const goal = currentPlan(project).goal;
    const metric = (label: Key, value: Assessed["mandatory"]) => {
      const progress = el("progress", { className: "cc-progress" });
      progress.max = value.total || 1;
      progress.value = value.done;
      progress.setAttribute("aria-label", t(label) + " · " + value.done + " / " + value.total);
      return el("div", { className: "cc-metric" },
        el("div", { className: "cc-metric-line" }, el("strong", { text: t(label) }),
          el("span", { className: "cc-metric-value", text: value.total ? value.done + " / " + value.total : t("noData") })),
        value.total ? progress : null,
        value.waived || value.archived ? muted([value.waived ? t("waived") + " " + value.waived : "",
          value.archived ? t("archived") + " " + value.archived : ""].filter(Boolean).join(" · ")) : null);
    };
    const statusRows = [...assessed.tasks.values()].filter(item => item.runnable);
    const totals = (["ready", "blocked", "review", "overdue"] as const).map(key => ({
      key, count: statusRows.filter(item => key === "overdue" ? item.overdue : item.status === key).length,
    }));
    const dueSoon = currentPlan(project).tasks.filter(task => {
      const state = assessed.tasks.get(task.id)!;
      const remaining = task.due ? Date.parse(task.due.at) - Date.now() : Infinity;
      return state.runnable && !["done", "archived", "waived"].includes(state.status) && remaining >= 0 && remaining <= 7 * 86400000;
    });
    const blocked = currentPlan(project).tasks.filter(task => assessed.tasks.get(task.id)?.status === "blocked").slice(0, 5);
    const [next] = assessed.next;
    const actions = next ? el("div", { className: "cc-next" }, el("span", { text: t("next") }),
      button(next.title, () => this.selectAndShow(next.id), "cc-text-button"),
      assessed.next.length > 1 ? collapsible("+" + (Math.min(5, assessed.next.length) - 1),
        ...assessed.next.slice(1, 5).map(item => row(button(item.title, () => this.selectAndShow(item.id), "cc-text-button")))) : null)
      : blocked.length ? el("div", { className: "cc-next" }, collapsible(t("blockers"),
        ...blocked.map(item => muted(item.title + " · " + this.blockers(project, item, assessed))))) : null;
    return el("div", { className: "cc-summary" },
      el("div", { className: "cc-metrics" }, metric("mandatory", assessed.mandatory), metric("optional", assessed.optional),
        el("div", { className: "cc-metric cc-workload" }, ...totals.map(({ key, count }) =>
          el("div", { className: "cc-metric-line cc-" + key }, el("span", { text: t(key) }), el("strong", { text: String(count) }))),
        goal.deadline ? muted(t("due") + " · " + formatDue(goal.deadline, t)) : null)),
      actions, dueSoon.length ? collapsible(t("dueReminder") + " · " + dueSoon.length,
        ...dueSoon.slice(0, 30).map(task => muted(task.title + " · " + formatDue(task.due!, t)))) : null);
  }
  private selectAndShow(id: string) {
    if (this.mode === "timeline" || this.mode === "queue") { this.mode = "list"; this.render(); }
    this.selectTask(id);
  }
  private projectInfo(project: Project) {
    const t = this.t;
    const plan = currentPlan(project);
    this.modal("projectDetails", dialog => {
      const skills = project.skills.map(item => {
        const status = item.projection?.status;
        const label = status === "archived" ? t("archived") : status === "review-required" ? t("reviewProblem") : item.projection ? t("current") : t("unlinked");
        return el("li", { text: [item.title, label,
          item.projection ? (item.projection.currentLevel ?? "—") + " / " + item.projection.targetLevel : "",
          item.projection ? t(item.projection.assurance) : ""].filter(Boolean).join(" · ") });
      });
      const info = [plan.goal.goal, plan.goal.outcome, plan.goal.constraints, plan.goal.language, plan.goal.horizon,
        ...plan.goal.resources, ...plan.goal.tags];
      dialog.body.append(el("h3", { text: plan.goal.title }),
        muted(t("revision") + " " + project.baselines.at(-1)!.revision),
        ...info.filter(Boolean).map(value => el("p", { className: "nx-preline", text: value })),
        ...(skills.length ? [outline(t("skills"), el("ul", { className: "nx-scroll-list" }, ...skills))] : []),
        row(button(t("close"), () => dialog.close())));
    });
  }
  private renderProject(project: Project, projects: Snapshot["projects"]) {
    const { t } = this;
    const plan = currentPlan(project);
    const selector = select([["", t("allProjects")], ...projects.map(item => [item.id, item.title + (item.archived ? " · " + t("archived") : "")] as const)], project.id);
    selector.dataset.focus = "projects";
    selector.onchange = () => this.setProject(selector.value);
    const search = line(this.query, 300);
    search.type = "search";
    search.placeholder = t("taskSearch");
    search.setAttribute("aria-label", t("taskSearch"));
    search.dataset.focus = "task-search";
    const filter = select([["all", t("all")], ...states.map(key => [key, t(key)] as const)], this.filter);
    const groups = select([["", t("allMilestones")], ...plan.tasks.filter(item => item.kind === "milestone").map(item => [item.id, item.title] as const)], this.group);
    const sort = select([["priority", t("priority")], ["due", t("due")], ["title", t("title")]], this.order);
    const modes = (["board", "list", "timeline", "queue"] as const).map(mode => {
      const action = button(t(mode), () => {
        this.mode = mode;
        this.render();
        this.root.querySelector<HTMLButtonElement>("[data-focus=mode-" + mode + "]")?.focus();
      });
      action.dataset.focus = "mode-" + mode;
      action.setAttribute("aria-pressed", String(this.mode === mode));
      return action;
    });
    const refresh = () => {
      this.query = search.value;
      this.filter = filter.value;
      this.group = groups.value;
      this.order = sort.value;
      this.page = 0; this.boardCount = 40;
      this.renderContent();
    };
    search.oninput = refresh;
    filter.onchange = groups.onchange = sort.onchange = () => {
      const board = this.content.querySelector<HTMLElement>(".cc-board");
      if (board) board.scrollLeft = 0;
      this.boardOffset = 0;
      refresh();
    };
    this.group = groups.value;
    this.content = el("div");
    const header = el("header", { className: "cc-project-head" },
      el("div", { className: "cc-project-identity" },
        button(t("allProjects"), () => { this.overview = true; this.render(); }, "cc-breadcrumb"),
        el("div", { className: "cc-project-title" }, el("h2", { text: plan.goal.title }), project.archived ?
          el("span", { className: "nx-badge cc-archived", text: t("archived") }) : null),
        el("p", { className: "cc-project-goal", text: plan.goal.goal })),
      el("div", { className: "cc-head-actions" },
        project.archived && !project.boardAccess.length ? null : button(t("boardAccess"), () => this.boardAccess(project)),
        project.archived ? null : button(t("newTask"), () => this.modal("newTask", d => taskEditor(this, d, project)), "nx-primary cc-new-task"),
        this.popover("project", t("projectMenu"), "⋯",
        field(t("projects"), selector),
        button(t("projectDetails"), () => this.projectInfo(project)),
        project.archived ? null : button(t("editGoal"), () => this.modal("editGoal", d => goalEditor(this, d, project))),
        project.archived ? null : button(t("aiPlan"), () => this.modal("aiPlan", d => aiPlan(this, d, project))),
        project.archived ? null : button(t("addSkill"), () => this.addSkill(project)),
        button(t("refreshSources"), () => this.reconcile(true)),
        button(t("transfer"), () => this.modal("transfer", d => exchange(this, d, project))),
        button(t("settings"), () => this.ctx.app.openSettings()),
        button(t(project.archived ? "restore" : "archive"), () => this.projectAction(project, project.archived ? "restore" : "archive")),
        project.archived && !project.evidence.length && !project.links.length && !project.journal.length ?
          button(t("deleteProject"), () => this.projectAction(project, "deleteProject")) : null)));
    const views = el("nav", { className: "cc-view-nav" }, ...modes);
    views.setAttribute("aria-label", t("workViews"));
    const layout = this.mode === "board" || this.mode === "list";
    const moreLanes = button(t("boardLanes"), () => {
      this.extraLanes = !this.extraLanes;
      moreLanes.setAttribute("aria-pressed", String(this.extraLanes));
      this.renderContent();
    }, "cc-lanes-toggle");
    moreLanes.setAttribute("aria-pressed", String(this.extraLanes));
    const filters = this.popover("filters", t("filters"), "≡", field(t("status"), filter),
      field(t("milestone"), groups), field(t("sort"), sort), this.mode === "board" ? moreLanes : null);
    this.root.append(header, this.metrics(project),
      el("div", { className: "cc-workbar" }, views, layout ? el("div", { className: "cc-board-controls" }, search, filters) : null),
      this.content);
    this.renderContent();
  }

  private groupOf(task: Task, byId: Map<string, Task>): Task | undefined {
    let candidate = task.parentId ? byId.get(task.parentId) : undefined;
    while (candidate && candidate.kind !== "milestone") candidate = candidate.parentId ? byId.get(candidate.parentId) : undefined;
    return candidate;
  }
  private blockers(project: Project, task: Task, assessed: Assessed) {
    const t = this.t;
    const state = assessed.tasks.get(task.id)!;
    const run = project.runtime.find(row => row.taskId === task.id);
    const names = state.blockers.map(id => currentPlan(project).tasks.find(item => item.id === id)?.title ?? compactId(id));
    if (run?.status === "blocked" && run.reason) names.push(run.reason);
    if (run?.status === "review" && run.reason) names.push(t("reviewProblem"));
    return names.join(", ");
  }
  private renderContent() {
    const project = this.current?.project;
    if (!project) return;
    this.rememberScroll();
    const { t } = this;
    const assessed = assessProject(project);
    if (this.mode === "queue") { this.content.replaceChildren(this.queue(project)); return; }
    if (this.mode === "timeline") { this.content.replaceChildren(this.timeline(project, assessed)); return; }
    const plan = currentPlan(project);
    const { byId } = taskIndex(plan.tasks);
    const query = this.query.toLowerCase().trim();
    const labels = new Map(project.runtime.map(item => [item.taskId, item.labels]));
    const tasks = plan.tasks.filter(item => {
      const state = assessed.tasks.get(item.id)!;
      return (this.filter === "all" || this.filter === state.status) &&
        (!this.group || this.groupOf(item, byId)?.id === this.group || item.id === this.group) &&
        (!query || [item.title, item.objective, ...item.tags, item.id,
          ...(labels.get(item.id) ?? [])].some(value => value.toLowerCase().includes(query)));
    }).sort((a, b) => {
      if (this.order === "title") return a.title.localeCompare(b.title) || a.id.localeCompare(b.id);
      if (this.order === "due") return (a.due?.at ?? "~").localeCompare(b.due?.at ?? "~") || a.id.localeCompare(b.id);
      return b.priority - a.priority || (a.due?.at ?? "~").localeCompare(b.due?.at ?? "~") || a.id.localeCompare(b.id);
    });
    if (this.selected && !byId.has(this.selected)) this.selected = null;
    this.details = el("aside", { className: "cc-details" });
    this.details.setAttribute("aria-label", t("task"));
    const left = this.mode === "board" ? this.board(project, tasks, assessed) : this.list(project, tasks, assessed);
    this.workspace = el("div", { className: "cc-workspace" }, left, this.details);
    this.content.replaceChildren(this.workspace);
    this.drawDetails(project);
    const board = this.content.querySelector<HTMLElement>(".cc-board");
    if (board) board.scrollLeft = this.boardOffset;
  }
  private openMove(project: Project, task: Task) {
    this.modal("changeStatus", dialog => moveEditor(this, dialog, project, task));
  }
  private taskCard(project: Project, task: Task, assessed: Assessed, inLane = false) {
    const { t } = this;
    const state = assessed.tasks.get(task.id)!;
    const action = button(task.title, () => this.selectTask(task.id), "cc-card-title");
    action.title = task.title;
    action.dataset.task = task.id;
    action.dataset.focus = "task-" + task.id;
    action.setAttribute("aria-pressed", String(this.selected === task.id));
    const block = this.blockers(project, task, assessed);
    const statusAction = button("⋯", () => this.openMove(project, task), "cc-card-action");
    statusAction.title = t("changeStatus");
    statusAction.setAttribute("aria-label", t("changeStatus") + " · " + task.title);
    const tags = [...new Set([...task.tags, ...(project.runtime.find(item => item.taskId === task.id)?.labels ?? [])])];
    const chips = [
      !inLane ? el("span", { className: "nx-badge cc-" + state.status, text: t(state.status) }) : null,
      !state.runnable ? el("span", { className: "cc-card-tag", text: t(task.kind === "milestone" ? "milestone" : "parent") }) : null,
      state.runnable && task.mandatory ? el("span", { className: "cc-card-tag cc-required", text: t("taskRequired") }) : null,
      ...tags.slice(0, 2).map(item => {
        const chip = el("span", { className: "cc-card-tag", text: item });
        chip.title = item;
        return chip;
      }),
    ].filter(item => item !== null);
    const card = el("article", { className: "cc-card" },
      el("div", { className: "cc-card-head" }, action, project.archived ? null : statusAction),
      chips.length ? el("div", { className: "cc-card-chips" }, ...chips) : null,
      task.due ? el("p", { className: "cc-card-date" + (state.overdue ? " cc-overdue" : ""),
        text: (state.overdue ? t("overdue") + " · " : "") + formatDue(task.due, t) }) : null,
      block && state.status === "blocked" ? el("p", { className: "cc-card-block", text: block }) : null);
    card.draggable = !project.archived && state.runnable;
    card.ondragstart = event => {
      if (!card.draggable || !event.dataTransfer) return;
      event.dataTransfer.setData("application/x-nexus-task", JSON.stringify({ projectId: project.id, taskId: task.id }));
      event.dataTransfer.effectAllowed = "move";
    };
    return card;
  }
  private list(project: Project, tasks: Task[], assessed: Assessed) {
    this.page = Math.max(0, Math.min(this.page, Math.ceil(tasks.length / 45) - 1));
    return outline(this.t("list"), ...(tasks.length ? tasks.slice(this.page * 45, (this.page + 1) * 45)
      .map(item => this.taskCard(project, item, assessed)) : [muted(this.t("noTasks"))]),
    this.pager(tasks.length, this.page, 45, page => { this.page = page; this.renderContent(); }));
  }
  private board(project: Project, tasks: Task[], assessed: Assessed) {
    const { t } = this;
    const index = taskIndex(currentPlan(project).tasks);
    const lanes = new Map<TaskStatus, Map<string, { label: string; tasks: Task[] }>>();
    for (const task of tasks) {
      const progress = assessed.tasks.get(task.id);
      if (!progress?.runnable) continue;
      const group = this.groupOf(task, index.byId);
      const key = group?.id ?? "";
      const groups = lanes.get(progress.status) ?? new Map<string, { label: string; tasks: Task[] }>();
      const list = groups.get(key) ?? { label: group?.title ?? t("ungrouped"), tasks: [] };
      list.tasks.push(task);
      groups.set(key, list);
      lanes.set(progress.status, groups);
    }
    const visibleStates = states.filter(key => this.filter === "all" ?
      workflow.has(key) || this.extraLanes || (key === "blocked" && lanes.has(key)) : this.filter === key);
    const board = el("div", { className: "cc-board" });
    board.style.setProperty("--cc-lane-count", String(Math.max(1, visibleStates.length)));
    board.setAttribute("role", "region");
    board.setAttribute("aria-label", t("board"));
    board.tabIndex = 0;
    for (const state of visibleStates) {
      const groups = lanes.get(state) ?? new Map<string, { label: string; tasks: Task[] }>();
      const total = [...groups.values()].reduce((sum, group) => sum + group.tasks.length, 0);
      let available = this.boardCount;
      const cards = [...groups].flatMap(([key, group]) => {
        const shown = group.tasks.slice(0, available);
        available -= shown.length;
        if (!shown.length) return [];
        return [(key && !this.group) || groups.size > 1 ?
          el("div", { className: "cc-lane-group" }, el("h5", { text: group.label }), ...shown.map(task => this.taskCard(project, task, assessed, true))) :
          el("div", { className: "cc-lane-group" }, ...shown.map(task => this.taskCard(project, task, assessed, true)))];
      });
      const lane = el("section", { className: "cc-lane cc-" + state },
        el("div", { className: "cc-lane-head" }, el("span", { className: "cc-lane-dot" }),
          el("h4", { text: t(state) }), el("span", { className: "cc-lane-count", text: String(total) })),
        ...(cards.length ? cards : [el("p", { className: "cc-lane-empty", text: t("emptyLane") })]),
        total > this.boardCount ? button(t("more"), () => { this.boardCount += 40; this.renderContent(); }) : null);
        lane.ondragover = event => {
          if (!project.archived && event.dataTransfer?.types.includes("application/x-nexus-task")) {
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
            lane.classList.add("cc-drop-target");
          }
        };
        lane.ondragleave = event => {
          if (!(event.relatedTarget instanceof Node) || !lane.contains(event.relatedTarget)) lane.classList.remove("cc-drop-target");
        };
        lane.ondrop = event => {
          event.preventDefault();
          lane.classList.remove("cc-drop-target");
          if (project.archived) return;
          const data = event.dataTransfer?.getData("application/x-nexus-task");
          if (!data || data.length > 200) return;
          try {
            const moved: unknown = JSON.parse(data);
            if (!moved || typeof moved !== "object" || !("projectId" in moved && "taskId" in moved) ||
                moved.projectId !== project.id || typeof moved.taskId !== "string") return;
            if (!index.executable.has(moved.taskId)) return;
            void this.act("move-manual", { projectId: project.id, taskId: moved.taskId, status: state });
          } catch { this.notice.replaceChildren(status(t("failure"), true)); }
        };
      board.append(lane);
    }
    const milestones = tasks.filter(task => !index.executable.has(task.id));
    return el("div", { className: "nx-form cc-main" },
      milestones.length ? collapsible(t("milestones") + " · " + milestones.length,
        row(...milestones.map(task => button(task.title, () => this.selectTask(task.id))))) : null,
      board);
  }

  private pager(total: number, page: number, size: number, callback: (page: number) => void) {
    const { t } = this;
    if (total <= size) return null;
    const previous = button(t("previous"), () => callback(page - 1));
    const next = button(t("more"), () => callback(page + 1));
    previous.disabled = page < 1;
    next.disabled = (page + 1) * size >= total;
    return row(previous, muted((page + 1) + " / " + Math.ceil(total / size)), next);
  }
  private queue(project: Project) {
    const { t } = this;
    const plan = currentPlan(project);
    const { byId } = taskIndex(plan.tasks);
    const assessment = assessProject(project);
    const review = plan.tasks.filter(task => assessment.tasks.get(task.id)?.status === "review");
    const runtime = new Map(project.runtime.map(item => [item.taskId, item]));
    const needed = project.evidence.filter(item => byId.has(item.taskId) && (item.decision === "candidate" ||
      (item.decision === "accepted" && (item.source.freshness !== "current" || runtime.get(item.taskId)?.assessmentRevision !== item.assessmentRevision)))).reverse();
    this.reviewPage = Math.max(0, Math.min(this.reviewPage, Math.ceil(needed.length / 30) - 1));
    return outline(t("queue"), ...(review.length ? [row(...review.slice(0, 50).map(task => button(task.title, () => this.selectAndShow(task.id))))] : []),
      ...needed.slice(this.reviewPage * 30, (this.reviewPage + 1) * 30).map(item => el("section", {}, el("h4", { text: byId.get(item.taskId)!.title }),
        this.claim(project, byId.get(item.taskId)!, item))),
      this.pager(needed.length, this.reviewPage, 30, page => { this.reviewPage = page; this.renderContent(); }),
      ...this.candidates.flatMap(item => {
        const related = byId.get(item.taskId);
        return related ? [el("section", {}, el("h4", { text: related.title }), this.claim(project, related, item, true))] : [];
      }), !needed.length && !review.length && !this.candidates.length ? muted(t("none")) : null);
  }
  private timeline(project: Project, assessed: Assessed) {
    const { t } = this;
    const plan = currentPlan(project);
    const groups = new Map<string, Task[]>();
    const scheduled = [...plan.tasks].sort((a, b) => (a.due?.at ?? "~").localeCompare(b.due?.at ?? "~"));
    for (const item of scheduled) {
      const date = item.due ? new Intl.DateTimeFormat("sv", { timeZone: item.due.zone, year: "numeric", month: "2-digit", day: "2-digit" })
        .format(new Date(item.due.at)) : t("noDeadline");
      const rows = groups.get(date) ?? [];
      rows.push(item);
      groups.set(date, rows);
    }
    const labels = { plan: "revisions", transition: "status", evidence: "evidence", native: "native", journal: "journal",
      exchange: "transfer", steps: "steps", project: "project", "board-access": "boardAccess", "board-agent": "agentChanges" } as const;
    const events = [...project.history].reverse();
    this.historyPage = Math.max(0, Math.min(this.historyPage, Math.ceil(events.length / 30) - 1));
    const deadlines = [...groups].map(([date, items]) => {
      const entries = items.map(item => row(button(skillName(item), () => this.selectAndShow(item.id)),
        muted(t(assessed.tasks.get(item.id)!.status) + (item.due ? " · " + formatDue(item.due, t) : ""))));
      return collapsible(date + " · " + items.length, ...entries);
    });
    const revisions = [...project.baselines].reverse().map(item => {
      const restore = !project.archived && item !== project.baselines.at(-1) ? button(t("compensate"), () => this.modal("compensate", dialog => {
        const expected = this.data().revision;
        const reason = line(t("revision") + " " + item.revision, 500, true);
        const controls = form(t, dialog, t("preview"), () => planPreview(this, dialog, project.id, item.plan, reason.value.trim(), expected,
          { back: () => dialog.body.replaceChildren(controls) }), field(t("reason"), reason));
        dialog.body.append(controls);
      })) : el("span");
      return collapsible(t("revision") + " " + item.revision + " · " + new Date(item.at).toLocaleString(),
        muted(item.reason), muted(item.plan.goal.title + " · " + item.plan.goal.goal), restore);
    });
    const history = events.slice(this.historyPage * 30, (this.historyPage + 1) * 30).map(entry =>
      collapsible(t(labels[entry.kind]) + " · " + new Date(entry.at).toLocaleString(), muted(entry.reason === "manual-status" ? t("manualStatus") : entry.reason),
        el("ul", {}, ...entry.details.map(value => el("li", { text: value })))));
    return el("div", { className: "nx-form" }, outline(t("timeline"), ...deadlines), outline(t("revisions"), ...revisions),
      outline(t("changes"), ...history, this.pager(events.length, this.historyPage, 30, page => {
        this.historyPage = page; this.renderContent();
      })));
  }

  private drawDetails(project: Project) {
    const { t } = this;
    const plan = currentPlan(project);
    const item = plan.tasks.find(task => task.id === this.selected);
    this.details.hidden = !item;
    this.workspace.classList.toggle("cc-has-detail", Boolean(item));
    if (!item) { this.details.replaceChildren(); return; }
    const assessed = assessProject(project);
    const state = assessed.tasks.get(item.id)!;
    const live = project.runtime.find(row => row.taskId === item.id)!;
    const canEdit = !project.archived;
    const canRecord = canEdit && state.runnable && live.status !== "archived";
    const title = el("h3", { text: item.title, className: "cc-detail-title" });
    title.tabIndex = -1;
    const close = button("×", () => this.closeTask(), "cc-close");
    close.title = t("closeTask");
    close.setAttribute("aria-label", t("closeTask"));
    const header = el("header", { className: "cc-detail-head" },
      el("div", { className: "cc-detail-heading" }, title,
        row(el("span", { className: "nx-badge cc-" + state.status, text: t(state.status) }),
          state.runnable && item.mandatory ? muted(t("taskRequired")) : null,
          live.manualStatus && state.status === "done" ? muted(t("manualStatus")) : null)), close);
    const tabs: [DetailMode, Key][] = [["overview", "detailOverview"], ...(state.runnable ?
      [["evidence", "evidence"], ["sessions", "detailSessions"]] as [DetailMode, Key][] : []), ["journal", "journal"]];
    if (!tabs.some(([mode]) => mode === this.detailMode)) this.detailMode = "overview";
    const buttons = tabs.map(([mode, label]) => {
      const action = button(t(label), () => {
        this.detailMode = mode;
        this.detailOffset = 0;
        this.drawDetails(project);
        this.details.querySelector<HTMLButtonElement>("[data-focus=detail-" + mode + "]")?.focus({ preventScroll: true });
      });
      action.dataset.focus = "detail-" + mode;
      action.setAttribute("aria-pressed", String(this.detailMode === mode));
      return action;
    });
    const navigation = el("nav", { className: "cc-detail-nav" }, ...buttons);
    navigation.setAttribute("aria-label", t("task"));
    const pane = el("div", { className: "cc-detail-body nx-form" });
    if (this.detailMode === "overview") {
      const block = this.blockers(project, item, assessed);
      const modelCreated = project.agentTasks.some(task => task.id === item.id);
      const metadata = [
        modelCreated ? t("agentTask") : "",
        item.due ? t(state.overdue ? "overdue" : "due") + " · " + formatDue(item.due, t) : "",
        item.effort === null ? "" : t("effort") + " · " + item.effort,
        item.parentId ? t("parent") + " · " + (plan.tasks.find(task => task.id === item.parentId)?.title ?? item.parentId) : "",
      ].filter(Boolean);
      const labels = [...new Set([...item.tags, ...live.labels])];
      pane.append(el("p", { className: "nx-preline cc-objective", text: item.objective }),
        ...(item.description ? [el("p", { className: "nx-preline", text: item.description })] : []),
        ...metadata.map(muted),
        ...(block && state.status === "blocked" ? [el("p", { className: "cc-detail-block", text: t("blockers") + " · " + block })] : []),
        ...(labels.length ? [el("div", { className: "cc-card-chips" }, ...labels.map(value => el("span", { className: "cc-card-tag", text: value })))] : []),
        row(canEdit ? button(t("editTask"), () => this.modal("editTask", d => taskEditor(this, d, project, item))) : null,
          canEdit ? button(t("changeStatus"), () => this.openMove(project, item)) : null,
          state.runnable ? button(t("prepare"), () => this.modal("prepare", d => handoff(this, d, project, item))) : null,
          canEdit && project.boardAccess.length && (state.status === "review" || project.completionApprovals.some(approval => approval.taskId === item.id))
            ? button(t("approveAICompletion"), () => this.authorizeCompletion(project, item)) : null),
        ...(item.steps.length ? [outline(t("detailProgress") + " · " + live.steps.length + " / " + item.steps.length, ...item.steps.map((value, index) => {
          const control = check(live.steps.includes(index));
          control.disabled = !canEdit || live.status === "archived";
          control.onchange = () => { void this.act("step", { projectId: project.id, taskId: item.id, index, checked: control.checked }); };
          return field(value, control);
        }))] : []),
        ...(item.criteria.length ? [outline(t("criteria"), ...item.criteria.map(criterion => el("div", { className: "cc-criterion" },
          el("strong", { text: criterion.title }), muted([t(criterion.required ? "required" : "optional"),
            criterion.required && state.missing.includes(criterion.id) ? t("reviewProblem") : "", criterion.method, criterion.oracle].filter(Boolean).join(" · ")))))] : []),
        ...(item.dependencies.length ? [outline(t("dependencies"), ...item.dependencies.map(id =>
          button(plan.tasks.find(task => task.id === id)?.title ?? id, () => this.selectTask(id), "cc-text-button")))] : []),
        ...(item.skills.length ? [muted(t("skills") + " · " + project.skills.filter(ref => item.skills.includes(ref.id))
          .map(ref => ref.title + " (" + t(ref.projection ? ref.projection.status === "archived" ? "archived" : "current" : "unlinked") + ")").join(", "))] : []),
        ...(item.resources.length ? [collapsible(t("resources"), el("ul", {}, ...item.resources.map(value => el("li", { text: value }))))] : []));
    } else if (this.detailMode === "evidence") {
      const proofs = project.evidence.filter(claim => claim.taskId === item.id).reverse();
      pane.append(row(canRecord ? button(t("addEvidence"), () => this.modal("addEvidence", d => claimEditor(this, d, project, item)), "nx-primary") : null,
        canRecord ? button(t("browseGraph"), () => this.graph(project, item)) : null), ...proofs.slice(0, 20).map(value => this.claim(project, item, value)));
      if (!proofs.length) pane.append(muted(t("none")));
      if (proofs.length > 20) pane.append(collapsible(t("more"), ...proofs.slice(20).map(value => this.claim(project, item, value))));
    } else if (this.detailMode === "sessions") {
      const links = project.links.filter(link => link.taskId === item.id);
      if (canRecord) pane.append(row(button(t("linkSession"), () => this.link(project, item), "nx-primary")));
      if (!links.length) pane.append(muted(t("none")));
      pane.append(...links.map(link => el("div", { className: "nx-subpanel" }, el("strong", { text: link.title || link.sessionId }),
        muted(t(link.status)), row(
          link.status === "current" ? button(t("openSession"), () => this.ctx.app.openSession(link.sessionId)) : null,
          link.status === "current" ? button(t("inspect"), () => this.session(project, item, link.sessionId)) : null,
          canEdit ? button(t("unlink"), () => this.act("link", { projectId: project.id, taskId: item.id, sessionId: link.sessionId, action: "remove" })) : null))));
    } else {
      const journal = project.journal.filter(entry => entry.taskId === item.id).reverse();
      if (canEdit) pane.append(row(button(t("addJournal"), () => this.modal("addJournal", d => journalEditor(this, d, project, item)), "nx-primary")));
      pane.append(...journal.slice(0, 30).map(entry => collapsible(t(entry.type) + " · " + new Date(entry.at).toLocaleString(),
        el("p", { className: "nx-preline", text: entry.detail }),
        entry.relatesTo ? muted(t("relates") + " · " + (journal.find(old => old.id === entry.relatesTo)?.detail ?? entry.relatesTo)) : muted(""))),
        collapsible(t("changes"), ...project.history.filter(entry => entry.taskId === item.id).slice(-20).reverse().map(entry =>
          muted(new Date(entry.at).toLocaleString() + " · " +
            [entry.reason === "manual-status" ? t("manualStatus") : entry.reason, ...entry.details].filter(Boolean).join(" · ")))));
    }
    this.details.replaceChildren(header, navigation, pane);
    this.details.scrollTop = this.detailOffset;
  }

}

function settings(ctx: PluginFrontendContext, container: HTMLElement, parent: AbortSignal) {
  const local = new AbortController();
  const signal = AbortSignal.any([parent, local.signal]);
  const root = el("div", { className: "nexus cc-settings" });
  const errors = el("div");
  const content = el("div");
  let t = translate("auto");
  let working = false;
  const close = () => { local.abort(); root.remove(); };
  const error = (reason: unknown) => { if (!signal.aborted) errors.replaceChildren(status(showError(reason, t), true)); };
  async function busy<T>(action: () => Promise<T>) {
    if (working || signal.aborted) return;
    working = true;
    errors.replaceChildren(status(t("loading")));
    try {
      const value = await action();
      if (signal.aborted) return;
      errors.replaceChildren();
      return value;
    } catch (reason) { error(reason); }
    finally { working = false; }
  }
  async function load() {
    const value = await busy(() => ctx.call<Snapshot>("snapshot", { projectId: null }));
    if (!value) {
      if (!signal.aborted) content.replaceChildren(button(t("retry"), load));
      return;
    }
    const prefs = value.settings ?? defaultCenterSettings;
    t = translate(prefs.language);
    const client: Client = { ctx, signal, data: () => value, t, selectTask: () => undefined,
      write: async (operation, body, expected) => { await ctx.call(operation, { body, expected, requestId: crypto.randomUUID() }); } };
    const dialog = { body: content, signal, report: error, busy, close: () => undefined };
    const lang = select([["auto", t("automatic")], ["en", "English"], ["ru", "Русский"]], prefs.language);
    const max = number(prefs.maxCandidates, 1, 25);
    const timeout = number(prefs.timeoutSeconds, 5, 120);
    const auto = check(prefs.autoCandidates);
    const method = area(prefs.defaultMethod);
    const criteria = area(prefs.defaultCriteria.join("\n"), 15030);
    const models = modelControl(client, dialog, prefs);
    const edit = form(t, dialog, t("save"), async () => {
      const saved = await busy(async () => {
        await client.write("settings", { language: lang.value, maxCandidates: Number(max.value), timeoutSeconds: Number(timeout.value),
          autoCandidates: auto.checked, defaultMethod: method.value.trim(), defaultCriteria: lines(criteria), ...models.value() }, value.revision);
        return true;
      });
      if (saved && !signal.aborted) {
        await load();
        if (!signal.aborted) errors.replaceChildren(status(t("saved")));
      }
    }, field(t("uiLanguage"), lang), field(t("defaultMethod"), method), field(t("defaultCriteria"), criteria), models.element,
    row(field(t("max"), max), field(t("timeout"), timeout)), field(t("autoCandidates"), auto));
    edit.lastElementChild?.lastElementChild?.remove();
    content.replaceChildren(edit);
  }
  root.append(errors, content);
  container.append(root);
  signal.addEventListener("abort", close, { once: true });
  void load();
  return close;
}

export function activate(ctx: PluginFrontendContext) {
  const view = ctx.registerView({ id: viewId, name: "Nexus Command Center", mount: (root, signal) => new View(ctx, signal).mount(root) });
  const action = ctx.registerAction({ id: "open-command-center", name: "Nexus Command Center",
    icon: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16m6-16v16M5 8h2m4 0h2m4 0h2m-14 4h2m4 0h2"/></svg>',
    run: () => ctx.app.openView(viewId) });
  const sidebar = ctx.placeAction({ id: "command-center-sidebar", actionId: "open-command-center", location: "sidebar" });
  const prefs = ctx.registerSettings((root, signal) => settings(ctx, root, signal));
  return () => { prefs(); sidebar(); action(); view(); };
}

