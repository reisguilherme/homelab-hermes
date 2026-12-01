import {test} from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {readFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";

const enabled = process.env.PLAYWRIGHT_PATH && process.env.CHROME_PATH;
test("Chromium records self-contained overlapping windows and commits the cursor in IndexedDB",
  {skip: !enabled, timeout: 45000}, async () => {
    const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
    const browser = await chromium.launch({executablePath: process.env.CHROME_PATH,
      headless: true, args: ["--autoplay-policy=no-user-gesture-required"]});
    try {
      const page = await browser.newPage();
      await page.route("http://localhost/capture/**", async route => {
        const name = new URL(route.request().url()).pathname.split("/").at(-1);
        assert.ok(["offscreen.html","offscreen.mjs","protocol.mjs","queue.mjs"].includes(name));
        const file = fileURLToPath(new URL(name, import.meta.url));
        await route.fulfill({body: await readFile(file), contentType: name.endsWith(".html") ? "text/html" : "text/javascript"});
      });
      await page.addInitScript(() => {
        let listener;
        Object.defineProperty(chrome, "runtime", {value: {
          id: "fixture", sendMessage: async () => {},
          onMessage: {addListener: fn => { listener = fn; }},
        }});
        window.sendToRecorder = m => new Promise(resolve => listener(
          {target: "recorder", ...m}, {id: "fixture"}, resolve));
        window.sources = [];
        // Generate remote and local audio independently. No real microphone or tab capture.
        navigator.mediaDevices.getUserMedia = async constraints => {
          const ctx = new AudioContext();
          const out = ctx.createMediaStreamDestination();
          const tone = ctx.createOscillator();
          tone.frequency.value = constraints.audio.mandatory ? 820 : 440;
          tone.connect(out);
          tone.start();
          await ctx.resume();
          window.sources.push(ctx);
          return out.stream;
        };
      });
      await page.goto("http://localhost/capture/offscreen.html");
      const chunks = await page.evaluate(async () => {
        const queue = await import("./queue.mjs");
        const meeting = {meeting_id:"synthetic", title:"Teste", domain:"personal", project_board:"personal",
                         started_at:new Date().toISOString()};
        const info = {micState:"active", speaker:"Teste", participants:["Teste"]};
        async function send(m) {
          const result = await window.sendToRecorder(m);
          if (!result.ok) throw new Error(result.error);
          return result.data;
        }
        const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
        await send({op:"start", streamId:"fixture", tabId:7, meeting, info});
        if (await send({op:"mic-status"}) !== "active") throw new Error("Microfone ativo não indicado");
        await pause(1000);
        await send({op:"metadata", tabId:7, info:{...info,micState:"muted"}});
        if (await send({op:"mic-status"}) !== "muted") throw new Error("Mute não indicado");
        await pause(1800);
        await send({op:"metadata", tabId:7, info});
        await pause(2800);
        if (await send({op:"mic-status"}) !== "unknown") throw new Error("Metadados expirados");
        await pause(6100);
        await send({op:"stop"});
        if (await queue.currentCapture()) throw new Error("Cursor ativo após encerramento");
        const events = [];
        for (let item = await queue.peek(); item; item = await queue.peek()) {
          const e = item.event;
          let duration, micBefore, micAfter;
          if (e.audio_b64) {
            const data = Uint8Array.from(atob(e.audio_b64), c => c.charCodeAt(0));
            if (data[0] !== 0x1a || data[1] !== 0x45) throw new Error("Sem cabeçalho EBML");
            const audio = await new OfflineAudioContext(1, 16000, 16000).decodeAudioData(data.buffer);
            duration = audio.duration;
            const samples = audio.getChannelData(0);
            function amplitude(t, frequency) {
              const n = 1600;
              let x = 0, y = 0;
              for (let i = 0; i < n; i++) {
                const s = samples[Math.floor(t * audio.sampleRate) + i];
                const angle = 2 * Math.PI * i * frequency / audio.sampleRate;
                x += s * Math.cos(angle); y += s * Math.sin(angle);
              }
              return Math.hypot(x, y) / n;
            }
            if (e.seq === 0) {
              micBefore = amplitude(0.5, 440);
              micAfter = amplitude(2, 440);
              if (amplitude(2,820) < 0.03) throw new Error("O áudio remoto foi silenciado");
              if (amplitude(6,440) > micBefore/10 || amplitude(6,820) < 0.03) throw new Error("Gate não expirou");
            }
          }
          events.push({type:e.event, seq:e.seq, offset:e.offset_ms, overlap:e.overlap_ms, duration, micBefore, micAfter});
          await queue.remove(item.key);
        }
        const deleted = {...meeting, meeting_id:"deleted"};
        const other = {...meeting, meeting_id:"other"};
        await queue.enqueue(deleted, {event:"start", seq:-1});
        await queue.enqueue(deleted, {event:"end", seq:0});
        await queue.enqueue(other, {event:"start", seq:-1});
        await queue.discardDeleted("deleted");
        if (await queue.queueSize() !== 1 || (await queue.peek()).event.meeting_id !== "other" ||
            (await queue.currentCapture()).meeting.meeting_id !== "other") throw new Error("Fila de outra reunião alterada");
        return events;
      });
      assert.deepEqual(chunks.map(c => [c.type,c.seq]), [["start",-1],["chunk",0],["chunk",1],["end",2]]);
      assert.ok(chunks[1].duration > 9.7 && chunks[1].duration < 10.5);
      assert.ok(chunks[2].duration > 2 && chunks[2].duration < 4);
      assert.ok(chunks[2].overlap >= 700 && chunks[2].overlap <= 1300);
      assert.ok(chunks[1].micBefore > 0.03 && chunks[1].micAfter < chunks[1].micBefore / 10);
    } finally { await browser.close(); }
});
