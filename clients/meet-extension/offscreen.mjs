import {enqueue} from "./queue.mjs";
import {mimeType, strideMs, windowMs} from "./protocol.mjs";

let session;
function tell(op, values = {}) {
  return chrome.runtime.sendMessage({target: "background", op, ...values}).catch(() => {});
}
function base64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(reader.result.split(",")[1]);
    reader.readAsDataURL(blob);
  });
}
function update(s, info, seenAt = performance.now()) {
  s.info = info;
  s.micSeenAt = seenAt;
  if (!s.gate) return;
  const t = s.context.currentTime;
  const remaining = Math.max(0, 2.5 - (performance.now() - seenAt) / 1000);
  s.micExpires = t + remaining;
  s.gate.gain.cancelScheduledValues(t);
  s.gate.gain.setValueAtTime(remaining && info.micState === "active" ? 1 : 0, t);
  s.gate.gain.setValueAtTime(0, s.micExpires);
}

function openWindow(s) {
  const recorder = new MediaRecorder(s.mix.stream, {mimeType, audioBitsPerSecond: 24000});
  const start = Math.round(performance.now() - s.zero);
  const seq = s.count++;
  const blobs = [];
  const rec = {recorder, start};
  s.recorders.add(rec);
  const previous = s.writes;
  let complete;
  const stopped = new Promise(resolve => { complete = resolve; });
  recorder.ondataavailable = ev => { if (ev.data.size) blobs.push(ev.data); };
  recorder.onerror = () => { s.error = "Falha no gravador Opus"; void finish(s); };
  recorder.onstop = () => {
    clearTimeout(rec.timer);
    s.recorders.delete(rec);
    complete();
  };
  s.writes = (async () => {
    await previous;
    await stopped;
    const end = rec.end ?? Math.round(performance.now() - s.zero);
    // Stop can fall inside the final 1s overlap. That window has no new audio.
    if (end <= s.lastEnd || end <= start || !blobs.length) return;
    const audio = await base64(new Blob(blobs, {type: mimeType}));
    await enqueue(s.meeting, {event: "chunk", seq, mime_type: mimeType, audio_b64: audio,
      offset_ms: start, duration_ms: end - start, overlap_ms: Math.max(0, s.lastEnd - start),
      speaker_hint: rec.info?.speaker || "Participante", participants: rec.info?.participants || []});
    s.lastEnd = end;
    s.persisted++;
    void tell("pending");
  })();
  s.writes.catch(error => { s.error = error.message; void finish(s); });
  recorder.start();
  rec.timer = setTimeout(() => stopWindow(s, rec), windowMs);
}

function stopWindow(s, rec) {
  if (rec.recorder.state === "inactive") return;
  rec.end = Math.round(performance.now() - s.zero);
  rec.info = s.info;
  rec.recorder.stop();
}

function repeat(s) {
  if (s.ending) return;
  openWindow(s);
  s.timer = setTimeout(() => repeat(s), strideMs);
}

async function start(message) {
  if (session) throw new Error("Gravação em andamento");
  if (!MediaRecorder.isTypeSupported(mimeType)) throw new Error("WebM Opus indisponível");
  const s = {meeting: message.meeting, tabId: message.tabId, callUrl: message.callUrl, recorders: new Set(), tracks: [],
    count: 0, persisted: 0, lastEnd: 0, writes: Promise.resolve(),
    info: message.info, micSeenAt: performance.now()};
  session = s;
  try {
    const tab = await navigator.mediaDevices.getUserMedia({video: false,
      audio: {mandatory: {chromeMediaSource: "tab", chromeMediaSourceId: message.streamId}}});
    s.tracks.push(...tab.getTracks());
    const mic = await navigator.mediaDevices.getUserMedia({video: false,
      audio: {channelCount: 1, echoCancellation: true, noiseSuppression: true}});
    s.tracks.push(...mic.getTracks());
    s.context = new AudioContext({sampleRate: 16000});
    s.mix = s.context.createMediaStreamDestination();
    s.mix.channelCount = 1;
    const remote = s.context.createMediaStreamSource(tab);
    remote.connect(s.context.destination);
    remote.connect(s.mix);
    s.gate = s.context.createGain();
    update(s, s.info, s.micSeenAt);
    s.context.createMediaStreamSource(mic).connect(s.gate).connect(s.mix);
    await s.context.resume();
    await enqueue(s.meeting, {event: "start", seq: -1, participants: s.info.participants || []});
    s.started = true;
    void tell("pending");
    s.zero = performance.now();
    repeat(s);
    tab.getAudioTracks()[0].onended = () => { void finish(s); };
  } catch (error) {
    await finish(s);
    throw error;
  }
}

function finish(s) {
  if (s.ending) return s.ending;
  s.ending = (async () => {
    try {
      clearTimeout(s.timer);
      for (const rec of s.recorders) stopWindow(s, rec);
      s.tracks.forEach(track => track.stop());
      await s.context?.close();
      try { await s.writes; }
      finally {
        if (s.started) {
          await enqueue(s.meeting, {event: "end", seq: s.persisted});
          void tell("pending");
        }
      }
    } finally {
      session = undefined;
      void tell("finished", {error: s.error, tabId: s.tabId});
    }
  })();
  return s.ending;
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.target !== "recorder" || sender.id !== chrome.runtime.id || sender.tab) return;
  (async () => {
    if (message.op === "start") return start(message);
    if (message.op === "mic-status") {
      if (!session) return null;
      return session.context?.state === "running" && session.context.currentTime < session.micExpires
        ? session.info?.micState || "unknown" : "unknown";
    }
    if (!session || (message.tabId !== undefined && message.tabId !== session.tabId)) return;
    if (message.op === "deleted" && message.id === session.meeting.meeting_id) return finish(session);
    if (["stop", "tab-closed", "meeting-ended"].includes(message.op) ||
        (message.op === "navigated" && message.url !== session.callUrl)) return finish(session);
    if (message.op === "metadata") update(session, message.info);
  })().then(data => reply({ok: true, data}), error => reply({ok: false, error: error.message}));
  return true;
});
