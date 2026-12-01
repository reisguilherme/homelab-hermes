import "./styles.css";
import { api, watchEvents } from "./api.ts";
import type { Board, Suggestion, Task, TaskDetail } from "./models.ts";
import { filterTasks, statuses, transcriptHref } from "./models.ts";
import { meetingsPanel } from "./panel.ts";
import {
  byId,
  button,
  el,
  errorMessage,
  link,
  markdown,
  select,
} from "./ui.ts";
import { createWidget } from "./widget.ts";

const standalone = location.pathname.replace(/\/+$/, "") === "/widget";
const route = new URLSearchParams(location.search);
const workspace = byId("workspace");
workspace.hidden = standalone;
document.body.classList.toggle("widget-page", standalone);
document.title = standalone ? "Hermes · TASKS" : "Hermes · Kanban";
let boards: Board[] = [];
let board = "";
let tasks: Task[] = [];
let columns: string[] = Object.keys(statuses);
let suggestions: Suggestion[] = [];
let accepted: Suggestion[] = [];
let projects = new Map<string, number>();
let selectedTask = "";
let refreshVersion = 0;
let drawerVersion = 0;
let delayed = 0;
let taskMutation = false;
let streamStop: (() => void)[] = [];
const streams = { kanban: false, meetings: false };
const picker = byId<HTMLSelectElement>("board");
const assignee = byId<HTMLSelectElement>("assignee");
const taskSearch = byId<HTMLInputElement>("task-search");
const drawer = byId<HTMLDialogElement>("drawer");
const feedback = byId("feedback");
const panel = meetingsPanel(() => board, invalidate);
const widget = createWidget(
  (slug) => void selectBoard(slug),
  refresh,
  standalone,
);
if (standalone) byId("widget-home").append(widget.root);
function report(error: unknown) {
  feedback.hidden = false;
  feedback.textContent = errorMessage(error);
}
function clearMessage() {
  feedback.hidden = true;
  feedback.textContent = "";
}
function syncWidget() {
  widget.update({ board, boards, tasks, suggestions, projects });
}
function showDrawer(title: string) {
  byId("drawer-title").textContent = title;
  if (!drawer.open) drawer.showModal();
}
byId("close-drawer").onclick = () => drawer.close();
drawer.addEventListener("close", () => {
  selectedTask = "";
  ++drawerVersion;
});
byId("show-inbox").onclick = () => {
  selectedTask = "";
  ++drawerVersion;
  byId("drawer-content").replaceChildren(widget.root);
  syncWidget();
  showDrawer("Entrada de sugestões");
};
byId("task-search").oninput = drawColumns;
assignee.onchange = drawColumns;
picker.onchange = () => void selectBoard(picker.value);
function drawDetail(detail: TaskDetail) {
  const target = byId("drawer-content");
  target.replaceChildren();
  const card = detail.task;
  const byline = el("div", "", "tools");
  byline.append(
    el("span", statuses[card.status] || card.status, "tag"),
    el("small", card.assignee || "Sem responsável"),
  );
  target.append(byline, el("h3", card.title), markdown(card.body || ""));
  const label = el("label", "Mover para");
  const state = select(
    "Mover card para",
    columns.map((value) => ({ value, name: statuses[value] || value })),
    card.status,
  );
  state.disabled = card.assignee !== "human";
  if (state.disabled)
    state.title =
      "Apenas cards atribuídos a human podem ser movidos neste quadro.";
  state.onchange = () => void move(card.id, state.value);
  label.append(state);
  target.append(label);
  const origin = accepted.find((s) => s.kanban_task_id === card.id);
  if (origin && !target.querySelector('a[href^="/?board="]')) {
    const ref = el("blockquote", origin.quote);
    ref.append(
      link(
        origin.meeting_title + " · " + origin.timestamp_label,
        transcriptHref(
          origin.source_board || board,
          origin.meeting_id,
          origin.segment_seq,
        ),
      ),
    );
    target.append(ref);
  }
  if (detail.parents?.length) {
    target.append(el("h3", "Dependências"));
    for (const parent of detail.parents) {
      const id = typeof parent === "string" ? parent : parent.id;
      target.append(
        button(
          typeof parent === "string" ? id : parent.title || id,
          () => void openTask(id),
          "widget-list-row",
        ),
      );
    }
  }
  if (detail.comments?.length) {
    target.append(el("h3", "Comentários"));
    for (const comment of detail.comments) {
      const row = el("article", "", "comment");
      row.append(
        el("strong", comment.author || "Comentário"),
        markdown(comment.body || comment.text || ""),
      );
      target.append(row);
    }
  }
}
async function openTask(id: string) {
  const version = ++drawerVersion;
  selectedTask = id;
  showDrawer("Detalhes do card");
  byId("drawer-content").replaceChildren(el("p", "Carregando…"));
  try {
    const detail = await api.task(board, id);
    if (selectedTask === id && version === drawerVersion) drawDetail(detail);
  } catch (error) {
    if (version === drawerVersion)
      byId("drawer-content").replaceChildren(
        el("p", errorMessage(error), "error"),
      );
  }
}
async function move(id: string, status: string) {
  const owner = board;
  if (
    taskMutation ||
    !tasks.some((t) => t.id === id && t.status !== status) ||
    !columns.includes(status)
  )
    return;
  taskMutation = true;
  try {
    await api.move(owner, id, status);
    await refresh();
  } catch (error) {
    report(error);
    if (selectedTask === id) void openTask(id);
  } finally {
    taskMutation = false;
  }
}
function drawColumns() {
  const list = byId("columns");
  list.replaceChildren();
  const filtered = filterTasks(tasks, taskSearch.value, assignee.value);
  for (const name of columns) {
    const cards = filtered.filter((card) => card.status === name);
    const col = el("section", "", "column");
    col.dataset.status = name;
    const heading = el("header", "", "column-head");
    heading.append(
      el("span", "", "dot"),
      el("h2", statuses[name] || name),
      el("span", String(cards.length), "count"),
    );
    col.append(heading);
    col.ondragover = (e) => {
      if (e.dataTransfer?.types.includes("application/x-hermes-task")) {
        e.preventDefault();
        col.classList.add("drop");
      }
    };
    col.ondragleave = () => col.classList.remove("drop");
    col.ondrop = (e) => {
      e.preventDefault();
      col.classList.remove("drop");
      const id = e.dataTransfer?.getData("application/x-hermes-task");
      if (id) void move(id, name);
    };
    for (const card of cards) {
      const item = button("", () => void openTask(card.id), "task");
      item.draggable = card.assignee === "human";
      item.ondragstart = (e) => {
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("application/x-hermes-task", card.id);
        }
      };
      item.append(el("strong", card.title));
      const meta = el("span", "", "card-meta");
      meta.append(el("span", card.assignee || "Sem responsável"));
      if (accepted.some((s) => s.kanban_task_id === card.id))
        meta.append(el("span", "Reunião", "tag"));
      item.append(meta);
      col.append(item);
    }
    if (!cards.length) col.append(el("p", "Sem cards", "empty"));
    list.append(col);
  }
}
async function refresh() {
  if (!board) return;
  const version = ++refreshVersion,
    owner = board,
    task = selectedTask,
    drawVersion = drawerVersion;
  const fetchCurrent = Promise.all([
    api.board(owner),
    api.inbox(owner),
    standalone
      ? Promise.resolve({ suggestions: [] })
      : api.inbox(owner, "accepted"),
  ]).then(([snapshot, inbox, origins]) => {
    if (version !== refreshVersion || board !== owner) return;
    tasks = snapshot.tasks;
    columns = snapshot.columns;
    suggestions = inbox.suggestions;
    accepted = origins.suggestions;
    projects.set(
      owner,
      tasks.filter((t) => t.status !== "done" && t.status !== "archived")
        .length,
    );
    const chosen = assignee.value;
    assignee.replaceChildren(new Option("Todos", ""));
    for (const who of [
      ...new Set(tasks.map((t) => t.assignee).filter((x): x is string => !!x)),
    ].sort())
      assignee.add(new Option(who, who));
    assignee.value = chosen;
    byId("inbox-count").textContent = String(suggestions.length);
    drawColumns();
    syncWidget();
    clearMessage();
  });
  const jobs: Promise<unknown>[] = [fetchCurrent];
  if (!standalone) {
    jobs.push(panel.refresh());
    if (task)
      jobs.push(
        Promise.all([api.task(owner, task), fetchCurrent]).then(([detail]) => {
          if (
            version === refreshVersion &&
            drawVersion === drawerVersion &&
            selectedTask === task
          )
            drawDetail(detail);
        }),
      );
  }
  if (widget.projectsVisible()) {
    jobs.push(
      Promise.all(
        boards
          .filter((b) => b.slug !== owner)
          .map(async (b) => {
            const result = await api.board(b.slug);
            return [
              b.slug,
              result.tasks.filter(
                (t) => t.status !== "done" && t.status !== "archived",
              ).length,
            ] as const;
          }),
      ).then((values) => {
        if (version === refreshVersion) {
          for (const [slug, n] of values) projects.set(slug, n);
          syncWidget();
        }
      }),
    );
  }
  const result = await Promise.allSettled(jobs);
  const failed = result.find((r) => r.status === "rejected");
  if (version === refreshVersion && failed?.status === "rejected")
    report(failed.reason);
}
function invalidate() {
  if (delayed) return;
  delayed = window.setTimeout(() => {
    delayed = 0;
    void refresh();
  }, 160);
}
function connect() {
  for (const stop of streamStop) stop();
  for (const key of ["kanban", "meetings"] as const) streams[key] = false;
  const showStatus = () => {
    const text =
      streams.kanban && streams.meetings ? "Ao vivo" : "Reconectando";
    const status = byId("connection");
    status.textContent = text;
    status.dataset.online = String(streams.kanban && streams.meetings);
  };
  showStatus();
  streamStop = (["kanban", "meetings"] as const).map((key) =>
    watchEvents(key, board, invalidate, (value) => {
      streams[key] = value;
      showStatus();
    }),
  );
}
async function selectBoard(slug: string, initial = false) {
  if (!boards.some((b) => b.slug === slug) || board === slug) return;
  board = slug;
  tasks = [];
  suggestions = [];
  accepted = [];
  selectedTask = "";
  if (drawer.open) drawer.close();
  picker.value = board;
  assignee.value = "";
  panel.reset();
  syncWidget();
  drawColumns();
  const params = initial
    ? new URLSearchParams(location.search)
    : new URLSearchParams();
  params.set("board", board);
  history.replaceState(null, "", location.pathname + "?" + params);
  connect();
  await refresh();
}
async function start() {
  try {
    const { boards: list } = await api.boards();
    boards = list;
    if (!boards.length) {
      report("Nenhum projeto disponível.");
      return;
    }
    picker.replaceChildren(...boards.map((b) => new Option(b.name, b.slug)));
    const wanted = route.get("board");
    await selectBoard(
      boards.some((b) => b.slug === wanted) ? wanted! : boards[0].slug,
      true,
    );
    if (standalone) return;
    if (route.has("task")) void openTask(route.get("task")!);
    else if (route.has("meeting")) {
      const n = route.has("seq") ? Number(route.get("seq")) : null;
      void panel.open(
        route.get("meeting")!,
        n !== null && Number.isInteger(n) && n >= 0 ? n : null,
      );
    }
  } catch (error) {
    report(error);
    feedback.append(
      button("Tentar novamente", () => {
        clearMessage();
        void start();
      }),
    );
  }
}
void start();
window.addEventListener("online", () => {
  if (board) invalidate();
  else void start();
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") invalidate();
});
