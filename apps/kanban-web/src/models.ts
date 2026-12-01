export type Task = {
  id: string;
  title: string;
  body?: string;
  status: string;
  assignee?: string | null;
};
export type Board = { slug: string; name: string };
export type Meeting = {
  id: string;
  title: string;
  started_at: string;
  status: string;
  project_board: string;
};
export type Segment = {
  seq: number;
  ts_label: string;
  speaker: string;
  text: string;
};
export type Suggestion = {
  id: string;
  title: string;
  project_board: string;
  source_board?: string;
  meeting_id: string;
  meeting_title: string;
  due_hint: string;
  quote: string;
  timestamp_label: string;
  segment_seq: number | null;
  status: string;
  kanban_task_id?: string;
};
export type SearchHit = Segment & {
  meeting_id: string;
  title?: string;
  meeting_title?: string;
  snippet?: string;
};
export type MeetingDetail = {
  meeting: Meeting;
  segments: Segment[];
  suggestions: Suggestion[];
};
export type TaskDetail = {
  task: Task;
  comments: { author?: string; body?: string; text?: string }[];
  parents: (string | Pick<Task, "title" | "id">)[];
};
export const statuses: Record<string, string> = {
  triage: "Triagem",
  todo: "A fazer",
  ready: "Pronto",
  running: "Em curso",
  blocked: "Bloqueado",
  review: "Revisão",
  done: "Concluído",
};

export function nextCursor(cursor: number, event: { id?: unknown }): number {
  return typeof event.id === "number" &&
    Number.isSafeInteger(event.id) &&
    event.id > cursor
    ? event.id
    : cursor;
}

export function transcriptHref(
  board: string,
  meeting: string,
  seq: number | null,
): string {
  const query = new URLSearchParams({ board, meeting });
  if (seq !== null) query.set("seq", String(seq));
  return "/?" + query;
}

export function safeMeetingLink(href: string): string | null {
  if (!href.startsWith("/?")) return null;
  const query = new URLSearchParams(href.slice(2));
  const board = query.get("board"),
    meeting = query.get("meeting"),
    seq = query.get("seq");
  if (
    !board ||
    !meeting ||
    !/^[\w-]+$/.test(board) ||
    !/^[\w-]+$/.test(meeting)
  )
    return null;
  if (seq !== null && !/^\d+$/.test(seq)) return null;
  return transcriptHref(board, meeting, seq === null ? null : Number(seq));
}

export function filterTasks(
  cards: Task[],
  query: string,
  assignee: string,
): Task[] {
  const term = query.trim().toLocaleLowerCase("pt-BR");
  return cards.filter(
    (card) =>
      (!assignee || card.assignee === assignee) &&
      (card.title + " " + (card.body || ""))
        .toLocaleLowerCase("pt-BR")
        .includes(term),
  );
}

export function groupByDay(meetings: Meeting[]) {
  const groups = new Map<string, Meeting[]>();
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  for (const meeting of [...meetings].sort(
    (a, b) => Date.parse(b.started_at) - Date.parse(a.started_at),
  )) {
    const date = new Date(meeting.started_at);
    let label = date.toLocaleDateString("pt-BR", {
      day: "numeric",
      month: "short",
      year: "numeric",
    });
    if (date.toDateString() === today.toDateString()) label = "Hoje";
    if (date.toDateString() === yesterday.toDateString()) label = "Ontem";
    const items = groups.get(label) || [];
    items.push(meeting);
    groups.set(label, items);
  }
  return Array.from(groups, ([label, items]) => ({ label, items }));
}
