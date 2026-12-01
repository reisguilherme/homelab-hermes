import { nextCursor } from "./models.ts";
import type {
  Board,
  Meeting,
  MeetingDetail,
  SearchHit,
  Suggestion,
  Task,
  TaskDetail,
} from "./models.ts";
const kanban = "/api/plugins/kanban";
const meetings = "/api/plugins/meetings";
const path = encodeURIComponent;
export class HttpError extends Error {
  status: number;
  constructor(status: number) {
    super("Falha na solicitação (HTTP " + status + ").");
    this.status = status;
  }
}
async function json<T>(url: string, method = "GET", body?: object): Promise<T> {
  const response = await fetch(url, {
    method,
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    headers: {
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) throw new HttpError(response.status);
  return response.json() as Promise<T>;
}
export const api = {
  boards: () => json<{ boards: Board[] }>(kanban + "/boards"),
  board: (board: string) =>
    json<{ tasks: Task[]; columns: string[] }>(
      kanban + "/board?" + new URLSearchParams({ board }),
    ),
  task: (board: string, id: string) =>
    json<TaskDetail>(
      kanban + "/tasks/" + path(id) + "?" + new URLSearchParams({ board }),
    ),
  move: (board: string, id: string, status: string) =>
    json<{ task: Task }>(
      kanban + "/tasks/" + path(id) + "?" + new URLSearchParams({ board }),
      "PATCH",
      { status },
    ),
  meetings: (board: string) =>
    json<{ meetings: Meeting[] }>(
      meetings + "/meetings?" + new URLSearchParams({ board }),
    ),
  meeting: (id: string) =>
    json<MeetingDetail>(meetings + "/meetings/" + path(id)),
  deleteMeeting: (id: string) =>
    json<{ deleted: boolean }>(meetings + "/meetings/" + path(id), "DELETE"),
  search: (board: string, q: string) =>
    json<{ results: SearchHit[] }>(
      meetings + "/meetings/search?" + new URLSearchParams({ board, q }),
    ),
  inbox: (board: string, status = "pending") =>
    json<{ suggestions: Suggestion[] }>(
      meetings + "/inbox?" + new URLSearchParams({ board, status }),
    ),
  edit: (
    id: string,
    body: Pick<Suggestion, "title" | "due_hint" | "project_board">,
  ) =>
    json<{ suggestion: Suggestion }>(
      meetings + "/inbox/" + path(id),
      "PATCH",
      body,
    ),
  decide: (id: string, decision: "accept" | "dismiss") =>
    json<{ suggestion: Suggestion }>(
      meetings + "/inbox/" + path(id) + "/" + decision,
      "POST",
      {},
    ),
  quick: (title: string, project_board: string, request_id: string) =>
    json<{ task_id: string; project_board: string }>(
      meetings + "/quick-task",
      "POST",
      { title, project_board, request_id },
    ),
};

export function watchEvents(
  plugin: "kanban" | "meetings",
  board: string,
  changed: () => void,
  connected: (open: boolean) => void,
): () => void {
  let cursor = 0;
  let stopped = false;
  let retry = 1000;
  let timer: number;
  let socket: WebSocket;
  function connect() {
    const url = new URL("/api/plugins/" + plugin + "/events", location.origin);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("since", String(cursor));
    if (plugin === "kanban") url.searchParams.set("board", board);
    socket = new WebSocket(url);
    socket.onopen = () => {
      if (!stopped) {
        retry = 1000;
        connected(true);
        changed();
      }
    };
    socket.onmessage = ({ data }) => {
      if (stopped) return;
      try {
        const next = nextCursor(cursor, JSON.parse(data));
        if (next > cursor) {
          cursor = next;
          changed();
        }
      } catch {
        socket.close();
      }
    };
    socket.onclose = () => {
      if (stopped) return;
      connected(false);
      timer = window.setTimeout(connect, retry);
      retry = Math.min(retry * 2, 30000);
    };
  }
  connect();
  return () => {
    stopped = true;
    clearTimeout(timer);
    socket.close();
  };
}
