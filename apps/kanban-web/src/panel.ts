import { api, HttpError } from "./api.ts";
import { groupByDay } from "./models.ts";
import type { Meeting, MeetingDetail, SearchHit } from "./models.ts";
import { el, byId, button, errorMessage, select } from "./ui.ts";

// Stable speaker colors and local day grouping follow the Entmoot transcript view.
function speakerHue(name: string) {
  let hash = 2166136261;
  for (const ch of name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim()) {
    hash ^= ch.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return String((hash >>> 0) % 360);
}
export function meetingsPanel(getBoard: () => string, invalidate: () => void) {
  const list = byId("meeting-list");
  const transcript = byId("transcript");
  const query = byId<HTMLInputElement>("meet-search");
  const notice = byId("meeting-notice");
  let meetings: Meeting[] = [];
  let detail: MeetingDetail | undefined;
  let selected = "";
  let speaker = "";
  let pendingSeq: number | null = null;
  let highlighted: number | null = null;
  let renderId = 0;
  let listVersion = 0;
  const deleting = new Set<string>();
  let searchId = 0;
  let searchTimer = 0;
  let searchActive = false;
  function showPanel(show: boolean) {
    byId("meetings-panel").hidden = !show;
    byId("toggle-panel").setAttribute("aria-expanded", String(show));
  }
  function message(text: string) {
    notice.textContent = text;
    notice.hidden = !text;
  }
  function closeDetail() {
    ++renderId;
    selected = "";
    detail = undefined;
    pendingSeq = highlighted = null;
    drawDetail();
  }
  function forget(id: string) {
    ++listVersion;
    ++searchId;
    meetings = meetings.filter((item) => item.id !== id);
    if (selected === id) closeDetail();
    const url = new URL(location.href);
    if (url.searchParams.get("meeting") === id) {
      url.searchParams.delete("meeting");
      url.searchParams.delete("seq");
      history.replaceState(null, "", url);
    }
    if (query.value.trim()) {
      list.replaceChildren();
      void search();
    } else drawList();
  }
  async function removeMeeting(meeting: Meeting) {
    if (meeting.status !== "ended" || deleting.has(meeting.id)) return;
    if (!window.confirm(
      `Excluir a reunião “${meeting.title}”? A transcrição e as sugestões serão apagadas. Os cards já aceitos continuarão no Kanban.`,
    )) return;
    const owner = getBoard();
    deleting.add(meeting.id);
    message("");
    drawDetail();
    try {
      const result = await api.deleteMeeting(meeting.id);
      if (result.deleted !== true) throw new Error("O servidor não confirmou a exclusão.");
    } catch (error) {
      if (getBoard() === owner && selected === meeting.id) {
        message(error instanceof HttpError && error.status === 409
          ? "Uma sugestão está sendo aceita. Tente excluir a reunião novamente em instantes."
          : "Não foi possível excluir a reunião. " + errorMessage(error));
        if (error instanceof HttpError && error.status === 404) invalidate();
      }
      return;
    } finally {
      deleting.delete(meeting.id);
      if (getBoard() === owner && selected === meeting.id) drawDetail();
    }
    if (getBoard() === owner) {
      const hadFocus = selected === meeting.id;
      forget(meeting.id);
      message(`Reunião “${meeting.title}” excluída.`);
      if (hadFocus) query.focus();
      invalidate();
    }
  }
  function drawDetail() {
    transcript.replaceChildren();
    if (!detail) return;
    const meeting = detail.meeting;
    const heading = el("div", "", "panel-heading");
    heading.append(
      el("h3", detail.meeting.title),
      button("Fechar", closeDetail),
    );
    transcript.append(heading);
    const remove = button(deleting.has(meeting.id) ? "Excluindo…" : "Excluir reunião", () => void removeMeeting(meeting));
    remove.disabled = meeting.status !== "ended" || deleting.has(meeting.id);
    transcript.append(remove);
    if (meeting.status !== "ended") {
      const hint = el("p", "Encerre a gravação para excluir esta reunião.", "meeting-hint");
      hint.id = "meeting-delete-hint";
      remove.setAttribute("aria-describedby", hint.id);
      transcript.append(hint);
    }
    const speakers = [
      ...new Set(detail.segments.map((s) => s.speaker || "Participante")),
    ];
    const picker = select(
      "Filtrar falante",
      [
        { name: "Todos os falantes", value: "" },
        ...speakers.map((s) => ({ value: s, name: s })),
      ],
      speaker,
    );
    picker.onchange = () => {
      speaker = picker.value;
      drawDetail();
    };
    transcript.append(picker);
    if (!detail.segments.length)
      transcript.append(el("p", "Aguardando transcrição.", "empty"));
    for (const segment of detail.segments) {
      const name = segment.speaker || "Participante";
      if (speaker && name !== speaker) continue;
      const row = el("article", "", "segment");
      row.id = "segment-" + segment.seq;
      row.style.setProperty("--hue", speakerHue(name));
      const who = el("div", "", "segment-meta");
      who.append(
        el("span", name[0], "avatar"),
        el("strong", name),
        el("time", segment.ts_label),
      );
      row.append(who, el("p", segment.text));
      transcript.append(row);
      if (highlighted === segment.seq) row.classList.add("highlight");
      if (pendingSeq === segment.seq) {
        row.tabIndex = -1;
        requestAnimationFrame(() => {
          row.scrollIntoView({ block: "center" });
          row.focus({ preventScroll: true });
        });
        pendingSeq = null;
      }
    }
  }
  async function open(id: string, seq: number | null = null) {
    showPanel(true);
    message("");
    detail = undefined;
    drawDetail();
    selected = id;
    speaker = "";
    pendingSeq = seq;
    highlighted = seq;
    const version = ++renderId;
    try {
      const data = await api.meeting(id);
      if (version !== renderId || selected !== id) return;
      detail = data;
      drawDetail();
    } catch (error) {
      if (version === renderId)
        transcript.replaceChildren(el("p", errorMessage(error), "error"));
    }
  }
  function drawList(hits?: SearchHit[]) {
    list.replaceChildren();
    if (hits) {
      if (!hits.length)
        list.append(el("p", "Nenhum trecho encontrado.", "empty"));
      for (const hit of hits) {
        const item = button(
          "",
          () => void open(hit.meeting_id, hit.seq),
          "meeting",
        );
        item.append(
          el("strong", hit.meeting_title || hit.title || hit.speaker),
          el("small", hit.ts_label + " · " + (hit.text || hit.snippet || "")),
        );
        list.append(item);
      }
      return;
    }
    if (!meetings.length)
      list.append(el("p", "Nenhuma reunião neste projeto.", "empty"));
    for (const group of groupByDay(meetings)) {
      list.append(el("h3", group.label, "day"));
      for (const meeting of group.items) {
        const item = button("", () => void open(meeting.id), "meeting");
        item.append(el("strong", meeting.title));
        const meta = el("span", "", "meeting-meta");
        meta.append(
          el(
            "time",
            new Date(meeting.started_at).toLocaleTimeString("pt-BR", {
              hour: "2-digit",
              minute: "2-digit",
            }),
          ),
        );
        if (meeting.status === "live") meta.append(el("span", "LIVE", "live"));
        item.append(meta);
        list.append(item);
      }
    }
  }
  async function search() {
    const term = query.value.trim();
    const version = ++searchId;
    if (!term) {
      searchActive = false;
      drawList();
      return;
    }
    searchActive = true;
    try {
      const { results } = await api.search(getBoard(), term);
      if (version === searchId) drawList(results);
    } catch (error) {
      if (version === searchId)
        list.replaceChildren(el("p", errorMessage(error), "error"));
    }
  }
  query.oninput = () => {
    ++searchId;
    clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => void search(), 220);
  };
  byId("toggle-panel").onclick = () => showPanel(byId("meetings-panel").hidden);
  byId("hide-panel").onclick = () => showPanel(false);
  return {
    open,
    reset() {
      ++renderId;
      ++listVersion;
      ++searchId;
      selected = "";
      speaker = "";
      pendingSeq = null;
      detail = undefined;
      query.value = "";
      searchActive = false;
      meetings = [];
      list.replaceChildren();
      message("");
      drawDetail();
    },
    async refresh() {
      const id = selected,
        board = getBoard(),
        version = renderId;
      const load = ++listVersion;
      const [items, current] = await Promise.all([
        api.meetings(board),
        id ? api.meeting(id).catch((error: unknown) => {
          if (error instanceof HttpError && error.status === 404) return null;
          throw error;
        }) : undefined,
      ]);
      if (board !== getBoard() || load !== listVersion) return;
      meetings = items.meetings;
      if (!query.value.trim()) drawList();
      else if (searchActive) void search();
      if (current && selected === id && version === renderId) {
        detail = current;
        drawDetail();
      } else if (current === null && selected === id && version === renderId) {
        forget(id);
        message("Esta reunião foi excluída.");
      }
    },
  };
}
