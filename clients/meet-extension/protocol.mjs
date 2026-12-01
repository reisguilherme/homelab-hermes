export const webhook = "https://hermes.greis.dev.br/webhooks/meeting-chunk";
export const mimeType = "audio/webm;codecs=opus";
export const windowMs = 10000;
export const strideMs = 9000;

export function validateBoard(board, domain) {
  if (!["personal", "work", "homelab"].includes(domain)) throw new Error("Domínio inválido");
  if (domain === "work" ? !/^work-[a-z0-9][a-z0-9-]{0,55}$/.test(board) : domain !== board) {
    throw new Error("Use personal, homelab ou um board work-<cliente>");
  }
}

export function requestId(e) {
  return [e.meeting_id, e.event, e.seq].join(":");
}

export class MeetingDeleted extends Error {}

export async function sendEvent(event, secret, fetcher = fetch, endpoint = webhook) {
  if (!secret) throw new Error("Configure a chave do webhook");
  const body = JSON.stringify(event);
  const now = String(Math.floor(Date.now() / 1000));
  const utf8 = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", utf8.encode(secret), {name: "HMAC", hash: "SHA-256"}, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, utf8.encode(now + "." + body));
  const hex = Array.from(new Uint8Array(signature), b => b.toString(16).padStart(2, "0")).join("");
  const response = await fetcher(endpoint, {
    method: "POST", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(120000),
    headers: {"Content-Type": "application/json", "X-Webhook-Signature-V2": "sha256=" + hex,
              "X-Webhook-Timestamp": now, "X-Request-ID": requestId(event)},
    body,
  });
  if (response.status === 410) {
    const gone = await response.json().catch(() => null);
    if (gone?.deleted === true && gone.meeting_id === event.meeting_id &&
        gone.event === event.event && gone.seq === event.seq) throw new MeetingDeleted("Reunião excluída");
  }
  if (!response.ok) throw new Error("Webhook HTTP " + response.status);
  const ack = await response.json();
  if (ack.committed !== true || ack.meeting_id !== event.meeting_id ||
      ack.event !== event.event || ack.seq !== event.seq) {
    throw new Error("Webhook sem confirmação do evento enviado");
  }
}
