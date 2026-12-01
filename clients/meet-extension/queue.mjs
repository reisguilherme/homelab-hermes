// The outbox and its capture cursor share one transaction. The cursor remains
// recoverable when Chrome exits before a recorder can flush its last window.
let opened;
function database() {
  if (!opened) opened = new Promise((resolve, reject) => {
    const request = indexedDB.open("hermes-meetings", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("events", {autoIncrement: true});
      request.result.createObjectStore("capture");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { opened = null; reject(request.error); };
  });
  return opened;
}

async function transaction(stores, mode, action) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    let result;
    const abort = error => { reject(error); tx.abort(); };
    tx.oncomplete = () => resolve(result);
    tx.onabort = tx.onerror = () => reject(tx.error || new Error("Falha na fila local"));
    action(tx, value => { result = value; }, abort);
  });
}

export function enqueue(meeting, event) {
  return transaction(["events", "capture"], "readwrite", (tx, _, abort) => {
    const capture = tx.objectStore("capture");
    const read = capture.get("active");
    read.onsuccess = () => {
      const active = read.result;
      if (event.event === "start" ? active || event.seq !== -1 :
          !active || active.meeting.meeting_id !== meeting.meeting_id || active.next !== event.seq) {
        abort(new Error("Sequência de captura inconsistente"));
        return;
      }
      tx.objectStore("events").add({...meeting, ...event});
      if (event.event === "end") capture.delete("active");
      else capture.put({meeting, next: event.seq + 1}, "active");
    };
  });
}

export function currentCapture() {
  return transaction(["capture"], "readonly", (tx, set) => {
    const read = tx.objectStore("capture").get("active");
    read.onsuccess = () => set(read.result);
  });
}

export function peek() {
  return transaction(["events"], "readonly", (tx, set) => {
    const read = tx.objectStore("events").openCursor();
    read.onsuccess = () => set(read.result && {key: read.result.key, event: read.result.value});
  });
}

export function remove(key) {
  return transaction(["events"], "readwrite", tx => tx.objectStore("events").delete(key));
}

export function discardDeleted(meetingId) {
  return transaction(["events", "capture"], "readwrite", tx => {
    const capture = tx.objectStore("capture");
    const active = capture.get("active");
    active.onsuccess = () => {
      if (active.result?.meeting.meeting_id === meetingId) capture.delete("active");
    };
    const read = tx.objectStore("events").openCursor();
    read.onsuccess = () => {
      const cursor = read.result;
      if (!cursor) return;
      if (cursor.value.meeting_id === meetingId) cursor.delete();
      cursor.continue();
    };
  });
}

export function queueSize() {
  return transaction(["events"], "readonly", (tx, set) => {
    const read = tx.objectStore("events").count();
    read.onsuccess = () => set(read.result);
  });
}
