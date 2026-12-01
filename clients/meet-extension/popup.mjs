const field = id => document.getElementById(id);
let recording = false;

async function call(op, data = {}) {
  const result = await chrome.runtime.sendMessage({target: "background", op, ...data});
  if (!result?.ok) throw new Error(result?.error || "Extensão indisponível");
  return result.data;
}
async function refresh() {
  const s = await call("status");
  recording = s.recording;
  field("secret").placeholder = s.configured ? "Salva neste navegador" : "Obrigatória";
  field("domain").value = s.domain;
  field("board").value = s.board;
  field("record").textContent = recording ? "Encerrar" : "Iniciar";
  field("status").textContent = [recording ? "Gravando" : "Parado", s.pending + " na fila", s.lastError].filter(Boolean).join(" · ");
}
function save() {
  return call("save", {board: field("board").value.trim(), domain: field("domain").value, secret: field("secret").value});
}
function on(id, fn) {
  field(id).addEventListener("click", async () => {
    field(id).disabled = true;
    try { await fn(); }
    catch (error) { field("status").textContent = error.message; }
    finally { field(id).disabled = false; }
  });
}
on("save", async () => { await save(); field("secret").value = ""; await refresh(); });
on("record", async () => {
  if (recording) await call("stop");
  else {
    const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
    await save();
    // Grant microphone access from a visible extension page before offscreen capture.
    // A dedicated tab can show the browser's permission dialog if the popup closes.
    const granted = await navigator.permissions.query({name: "microphone"});
    if (granted.state !== "granted") {
      await chrome.tabs.create({url: chrome.runtime.getURL("microphone.html")});
      return;
    }
    await call("start", {tabId: tab.id, domain: field("domain").value, board: field("board").value.trim()});
  }
  await refresh();
});
field("domain").onchange = () => {
  field("board").value = field("domain").value === "work" ? "work-" : field("domain").value;
};
on("widget", () => chrome.tabs.create({url: "https://kanban.greis.dev.br/widget"}));
refresh().catch(error => { field("status").textContent = error.message; });

const micLabels = {active: "Microfone ativo", muted: "Microfone mutado", unknown: "Microfone não detectado"};
async function updateMicrophone() {
  const state = await call("mic-status").catch(() => "unknown");
  const text = micLabels[state] || micLabels.unknown;
  if (field("mic-status").textContent !== text) field("mic-status").textContent = text;
  setTimeout(updateMicrophone, 500);
}
void updateMicrophone();
