import { api } from "./api.ts";
import { transcriptHref } from "./models.ts";
import type { Board, Suggestion, Task } from "./models.ts";
import { button, el, errorMessage, link, select } from "./ui.ts";

interface Context {
  board: string;
  boards: Board[];
  tasks: Task[];
  suggestions: Suggestion[];
  projects: Map<string, number>;
}
type PipApi = {
  documentPictureInPicture?: {
    window?: Window;
    requestWindow: (options: {
      width: number;
      height: number;
    }) => Promise<Window>;
  };
};
function preference(key: string, fallback: string) {
  try {
    return localStorage.getItem(key) || fallback;
  } catch {
    return fallback;
  }
}
export function createWidget(
  changeBoard: (slug: string) => void,
  refresh: () => Promise<void>,
  standalone: boolean,
) {
  const root = el("section", "", "widget");
  const head = el("header", "", "widget-head");
  const tabs = el("nav", "", "tabs");
  tabs.setAttribute("aria-label", "Abas da triagem");
  const content = el("div", "", "widget-content");
  const footer = el("footer", "", "widget-foot");
  const info = el("p", "", "notice");
  info.setAttribute("role", "status");
  const selectBoard = el("div", "", "widget-board");
  const quick = el("form", "", "quick");
  const note = el("input");
  note.placeholder = "Anotar algo…";
  note.required = true;
  note.maxLength = 300;
  note.setAttribute("aria-label", "Anotar uma tarefa");
  const add = el("button", "+");
  add.type = "submit";
  add.setAttribute("aria-label", "Criar tarefa");
  quick.append(note, add);
  let data: Context = {
    board: "",
    boards: [],
    tasks: [],
    suggestions: [],
    projects: new Map(),
  };
  let tab: "Entrada" | "Hoje" | "Projetos" = "Entrada";
  let editing = "";
  let busy = false;
  let lastNote: { title: string; board: string; id: string } | undefined;
  let minimized = false;
  const expanded = new Set<string>();
  let theme = preference("hermes-theme", "escuro");
  let size = preference("hermes-density", "M");
  const appearance = el("div", "", "appearance");
  const themeButton = button("", () => {
    theme = theme === "claro" ? "escuro" : "claro";
    style();
  });
  const density = select(
    "Tamanho do widget",
    ["P", "M", "G"].map((v) => ({ value: v, name: v })),
    size,
  );
  density.onchange = () => {
    size = density.value;
    style();
  };
  appearance.append(themeButton, el("span", "Tamanho"), density);
  function style() {
    document.documentElement.dataset.theme = theme;
    root.ownerDocument.documentElement.dataset.theme = theme;
    root.dataset.density = size;
    themeButton.textContent = theme === "claro" ? "Tema escuro" : "Tema claro";
    try {
      localStorage.setItem("hermes-theme", theme);
      localStorage.setItem("hermes-density", size);
    } catch {}
  }
  async function action(work: () => Promise<unknown>, done?: () => void) {
    if (busy) return;
    busy = true;
    root.setAttribute("aria-busy", "true");
    info.textContent = "";
    try {
      await work();
      done?.();
      await refresh();
    } catch (error) {
      info.textContent = errorMessage(error);
    } finally {
      busy = false;
      root.removeAttribute("aria-busy");
    }
  }
  quick.onsubmit = (event) => {
    event.preventDefault();
    const title = note.value.trim();
    if (!title || !data.board) return;
    if (lastNote?.title !== title || lastNote.board !== data.board)
      lastNote = { title, board: data.board, id: crypto.randomUUID() };
    const request = lastNote;
    void action(
      () => api.quick(request.title, request.board, request.id),
      () => {
        lastNote = undefined;
        note.value = "";
        info.textContent = "Tarefa adicionada à triagem.";
      },
    );
  };
  function inlineForm(item: Suggestion) {
    const form = el("form", "", "edit-form");
    const title = el("input");
    title.value = item.title;
    title.required = true;
    title.maxLength = 300;
    const due = el("input");
    due.value = item.due_hint || "";
    const board = select(
      "Projeto",
      data.boards.map((b) => ({ value: b.slug, name: b.name })),
      item.project_board,
    );
    for (const [text, field] of [
      ["Título", title],
      ["Projeto", board],
      ["Prazo", due],
    ] as const) {
      const label = el("label", text);
      label.append(field);
      form.append(label);
    }
    const save = el("button", "Salvar", "primary");
    save.type = "submit";
    form.append(
      save,
      button("Cancelar", () => {
        editing = "";
        draw();
      }),
    );
    form.onsubmit = (e) => {
      e.preventDefault();
      if (!title.value.trim()) return;
      void action(
        () =>
          api.edit(item.id, {
            title: title.value.trim(),
            due_hint: due.value.trim(),
            project_board: board.value,
          }),
        () => {
          editing = "";
          draw();
        },
      );
    };
    return form;
  }
  function inboxItem(item: Suggestion) {
    const card = el("article", "", "suggestion");
    const row = el("div", "", "panel-heading");
    row.append(
      el("span", item.project_board, "tag"),
      button(
        "✎",
        () => {
          editing = item.id;
          draw();
          content.querySelector("input")?.focus();
        },
        "icon",
      ),
    );
    row.lastElementChild?.setAttribute(
      "aria-label",
      "Editar sugestão " + item.title,
    );
    card.append(row);
    if (editing === item.id) {
      card.append(inlineForm(item));
      return card;
    }
    card.append(
      el("h3", item.title),
      el("small", "Meet · " + item.meeting_title),
    );
    if (item.due_hint) card.append(el("small", item.due_hint));
    if (item.quote) {
      const shown = expanded.has(item.id);
      const toggle = button(
        shown ? "Ocultar trecho" : "Ver trecho",
        () => {
          if (shown) expanded.delete(item.id);
          else expanded.add(item.id);
          draw();
        },
        "text-btn",
      );
      toggle.setAttribute("aria-expanded", String(shown));
      card.append(toggle);
      if (shown) {
        const quote = el("blockquote", item.quote);
        quote.append(
          link(
            item.timestamp_label + " ↗",
            transcriptHref(
              item.source_board || item.project_board,
              item.meeting_id,
              item.segment_seq,
            ),
            true,
          ),
        );
        card.append(quote);
      }
    }
    const actions = el("div", "", "tools");
    actions.append(
      button(
        "✓ Aceitar",
        () =>
          void action(
            () => api.decide(item.id, "accept"),
            () => {
              info.textContent = "Card aceito em triagem.";
            },
          ),
        "primary",
      ),
      button(
        "Descartar",
        () =>
          void action(
            () => api.decide(item.id, "dismiss"),
            () => {
              info.textContent = "Sugestão descartada.";
            },
          ),
      ),
    );
    card.append(actions);
    return card;
  }
  function draw() {
    tabs.replaceChildren();
    content.replaceChildren();
    const active = data.tasks.filter(
      (task) => task.status !== "done" && task.status !== "archived",
    );
    for (const name of ["Entrada", "Hoje", "Projetos"] as const) {
      const count =
        name === "Entrada"
          ? data.suggestions.length
          : name === "Hoje"
            ? active.length
            : data.boards.length;
      const control = button(
        name + " " + count,
        () => {
          editing = "";
          tab = name;
          draw();
          if (name === "Projetos") void refresh();
        },
        tab === name ? "selected" : "",
      );
      control.setAttribute("aria-pressed", String(tab === name));
      tabs.append(control);
    }
    if (tab === "Entrada") {
      if (!data.suggestions.length)
        content.append(
          el("p", "Nenhuma sugestão pendente neste projeto.", "empty"),
        );
      for (const item of data.suggestions) content.append(inboxItem(item));
    } else if (tab === "Hoje") {
      if (!active.length)
        content.append(el("p", "Nenhuma tarefa ativa neste projeto.", "empty"));
      for (const task of active) {
        const target = link(
          task.title,
          "/?" + new URLSearchParams({ board: data.board, task: task.id }),
          true,
        );
        target.className = "widget-list-row";
        content.append(target);
      }
    } else {
      for (const b of data.boards) {
        const count = data.projects.get(b.slug);
        const row = button(
          b.name,
          () => {
            changeBoard(b.slug);
            tab = "Hoje";
            draw();
          },
          "widget-list-row",
        );
        row.append(
          el("span", count === undefined ? "…" : String(count), "count"),
        );
        content.append(row);
      }
    }
  }
  let detached: Window | undefined;
  async function pin() {
    if (detached && !detached.closed) {
      detached.focus();
      return;
    }
    const pip = (window as Window & PipApi).documentPictureInPicture;
    if (!pip) {
      const url = "/widget?" + new URLSearchParams({ board: data.board });
      window.open(url, "_blank", "popup,noopener,width=360,height=600");
      return;
    }
    try {
      const target = await pip.requestWindow({ width: 360, height: 600 });
      detached = target;
      target.document.title = "Hermes · TASKS";
      target.document.documentElement.lang = "pt-BR";
      for (const sheet of document.querySelectorAll(
        'link[rel="stylesheet"],style',
      ))
        target.document.head.append(sheet.cloneNode(true));
      const home = root.parentElement!;
      target.document.body.append(root);
      style();
      target.addEventListener(
        "pagehide",
        () => {
          home.append(root);
          detached = undefined;
        },
        { once: true },
      );
    } catch (error) {
      info.textContent = errorMessage(error);
    }
  }
  head.append(
    el("span", "H", "emblem"),
    el("h2", "TASKS"),
    el("span", "", "spacer"),
  );
  if (standalone) {
    const pinBtn = button("📌", () => void pin(), "icon");
    pinBtn.setAttribute("aria-label", "Fixar widget sobre outras janelas");
    const minimize = button(
      "−",
      () => {
        minimized = !minimized;
        for (const item of [selectBoard, tabs, content, footer])
          item.hidden = minimized;
        minimize.setAttribute("aria-expanded", String(!minimized));
      },
      "icon",
    );
    minimize.setAttribute("aria-label", "Minimizar ou expandir widget");
    head.append(pinBtn, minimize);
  } else head.append(link("Abrir widget ↗", "/widget", true));
  footer.append(quick, appearance);
  root.append(head, selectBoard, tabs, content, info, footer);
  style();
  return {
    root,
    projectsVisible: () => tab === "Projetos" && root.isConnected,
    update(state: Context) {
      const previous = data;
      data = state;
      if (previous.board !== data.board) {
        editing = "";
        expanded.clear();
        info.textContent = "";
      }
      const openWidget =
        root.querySelector<HTMLAnchorElement>(".widget-head a");
      if (openWidget)
        openWidget.href =
          "/widget?" + new URLSearchParams({ board: data.board });
      const options = data.boards.map((b) => ({ value: b.slug, name: b.name }));
      const field = select("Projeto do widget", options, data.board);
      field.onchange = () => changeBoard(field.value);
      selectBoard.replaceChildren(field);
      if (
        editing &&
        data.suggestions.some((s) => s.id === editing) &&
        content.querySelector(".edit-form")
      )
        return;
      editing = "";
      draw();
    },
  };
}
