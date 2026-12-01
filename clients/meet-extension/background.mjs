import {sendEvent, MeetingDeleted, validateBoard} from "./protocol.mjs";
import {currentCapture, discardDeleted, enqueue, peek, queueSize, remove} from "./queue.mjs";

const settingsReady = chrome.storage.local.setAccessLevel({accessLevel: "TRUSTED_CONTEXTS"});
let draining, creating, changing;
const retryAlarm = "hermes-delivery";

async function drain() {
  if (draining) return draining;
  draining = (async () => {
    await settingsReady;
    const {secret, nextAttempt = 0, failures = 0} = await chrome.storage.local.get(["secret", "nextAttempt", "failures"]);
    if (!secret || Date.now() < nextAttempt) return;
    try {
      for (let item = await peek(); item; item = await peek()) {
        try {
          await sendEvent(item.event, secret);
          await remove(item.key);
        } catch (error) {
          if (!(error instanceof MeetingDeleted)) throw error;
          const id = item.event.meeting_id;
          if ((await currentCapture())?.meeting.meeting_id === id && (await contexts()).length) {
            const reply = await chrome.runtime.sendMessage({target: "recorder", op: "deleted", id});
            if (!reply?.ok) throw new Error("Falha ao encerrar captura de reunião excluída");
          }
          await discardDeleted(id);
        }
      }
      await chrome.storage.local.remove(["nextAttempt", "failures", "lastError"]);
    } catch (error) {
      const next = Date.now() + Math.min(300000, 1000 * 2 ** Math.min(9, failures));
      await chrome.storage.local.set({failures: failures + 1, nextAttempt: next, lastError: error.message});
      await chrome.alarms.create("hermes-retry", {when: next});
    }
  })().finally(() => { draining = undefined; });
  return draining;
}

function contexts() {
  return chrome.runtime.getContexts({contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [chrome.runtime.getURL("offscreen.html")]});
}

async function ensureDocument() {
  if (!creating) creating = (async () => {
    if (!(await contexts()).length) await chrome.offscreen.createDocument({
      url: "offscreen.html", reasons: ["USER_MEDIA"],
      justification: "Capturar a aba e o microfone durante a reunião.",
    });
  })().finally(() => { creating = undefined; });
  return creating;
}

async function closeInterruptedCapture() {
  const active = await currentCapture();
  if (active && !(await contexts()).length) {
    await enqueue(active.meeting, {event: "end", seq: active.next});
  }
}

async function heartbeat() {
  if (!changing) await closeInterruptedCapture();
  await drain();
}
chrome.alarms.onAlarm.addListener(() => { heartbeat().catch(console.error); });
chrome.runtime.onInstalled.addListener(() => chrome.alarms.create(retryAlarm, {periodInMinutes: 1}));
chrome.runtime.onStartup.addListener(async () => {
  await chrome.alarms.create(retryAlarm, {periodInMinutes: 1});
  await heartbeat();
});

async function stop() {
  if ((await contexts()).length) {
    const reply = await chrome.runtime.sendMessage({target: "recorder", op: "stop"});
    if (!reply?.ok) throw new Error(reply?.error || "Falha ao encerrar a captura");
  }
  await chrome.action.setBadgeText({text: ""});
}

async function start(tabId, board, domain) {
  validateBoard(board, domain);
  const {secret} = await chrome.storage.local.get("secret");
  if (!secret) throw new Error("Configure a chave antes de iniciar");
  const tab = await chrome.tabs.get(tabId);
  if (!tab.url?.startsWith("https://meet.google.com/")) throw new Error("Abra uma chamada do Google Meet");
  await closeInterruptedCapture();
  if (await currentCapture()) throw new Error("Já existe uma captura em andamento");
  await ensureDocument();
  const streamId = await chrome.tabCapture.getMediaStreamId({targetTabId: tabId});
  const info = await chrome.tabs.sendMessage(tabId, {op: "meeting-info"});
  const meeting = {meeting_id: crypto.randomUUID(), started_at: new Date().toISOString(),
    project_board: board, domain, title: info.title || tab.title || "Google Meet"};
  const reply = await chrome.runtime.sendMessage({target: "recorder", op: "start", streamId, tabId,
    callUrl: tab.url.split(/[?#]/)[0], meeting, info});
  if (!reply?.ok) throw new Error(reply?.error || "Falha ao iniciar captura");
  await chrome.action.setBadgeText({text: "REC"});
}

async function dispatch(m, sender) {
  await settingsReady;
  if (sender.id !== chrome.runtime.id) return;
  if (sender.url?.startsWith("https://meet.google.com/") && ["metadata", "meeting-ended"].includes(m.op)) {
    if ((await contexts()).length) {
      await chrome.runtime.sendMessage({target: "recorder", op: m.op, tabId: sender.tab.id, info: m.info});
    }
    return;
  }
  if (sender.url === chrome.runtime.getURL("offscreen.html")) {
    if (m.op === "pending") { void drain(); return; }
    if (m.op === "finished") {
      await chrome.action.setBadgeText({text: ""});
      if (Number.isInteger(m.tabId)) {
        await chrome.tabs.sendMessage(m.tabId, {op: "stop-watching"}).catch(() => {});
      }
      if (m.error) await chrome.storage.local.set({lastError: m.error});
    }
    return;
  }
  if (sender.url !== chrome.runtime.getURL("popup.html")) return;
  if (m.op === "mic-status") {
    if ((await contexts()).length) {
      const result = await chrome.runtime.sendMessage({target: "recorder", op: "mic-status"});
      if (result?.data) return result.data;
    }
    const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
    if (!tab?.url?.startsWith("https://meet.google.com/")) return "unknown";
    return chrome.tabs.sendMessage(tab.id, {op: "mic-status"}).catch(() => "unknown");
  }
  if (m.op === "save") {
    const settings = {board: m.board, domain: m.domain};
    validateBoard(m.board, m.domain);
    if (m.secret) settings.secret = m.secret;
    await chrome.storage.local.set(settings);
    await chrome.storage.local.remove(["nextAttempt", "failures", "lastError"]);
    void drain();
  } else if (m.op === "start" || m.op === "stop") {
    if (changing) throw new Error("Captura em transição");
    changing = true;
    try {
      if (m.op === "start") await start(m.tabId, m.board, m.domain);
      else await stop();
    } finally { changing = false; }
  } else if (m.op === "status") {
    const {secret, board = "personal", domain = "personal", lastError} =
      await chrome.storage.local.get(["secret", "board", "domain", "lastError"]);
    return {configured: Boolean(secret), board, domain, lastError,
      recording: Boolean(await currentCapture()), pending: await queueSize()};
  }
}

chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (m.target !== "background") return;
  dispatch(m, sender).then(data => reply({ok: true, data}), error => reply({ok: false, error: error.message}));
  return true;
});

chrome.tabs.onRemoved.addListener(async tabId => {
  if ((await contexts()).length) await chrome.runtime.sendMessage({target: "recorder", op: "tab-closed", tabId});
});
chrome.tabs.onUpdated.addListener(async (tabId, change) => {
  if (change.url && (await contexts()).length) await chrome.runtime.sendMessage({
    target: "recorder", op: "navigated", tabId, url: change.url.split(/[?#]/)[0],
  });
});
