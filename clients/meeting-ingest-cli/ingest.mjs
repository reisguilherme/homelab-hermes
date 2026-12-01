#!/usr/bin/env node
import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { sendEvent, MeetingDeleted, mimeType, validateBoard, windowMs, strideMs, webhook } from "../meet-extension/protocol.mjs";

const samplesPerMs = 16;
const bytesPerMs = samplesPerMs * 2;

export async function* pcmWindows(stream) {
  let data = Buffer.alloc(0), offset = 0, lastEnd = 0;
  for await (const block of stream) {
    data = Buffer.concat([data, block]);
    while (data.length >= windowMs * bytesPerMs) {
      yield {data: data.subarray(0, windowMs * bytesPerMs), offset};
      lastEnd = offset + windowMs;
      offset += strideMs;
      data = data.subarray(strideMs * bytesPerMs);
    }
  }
  if (offset + data.length / bytesPerMs > lastEnd) yield {data, offset};
}

function ffmpeg(args, input) {
  const child = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostdin", ...args],
                      {stdio: [input ? "pipe" : "ignore", "pipe", "inherit"], windowsHide: true});
  const done = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve() : reject(new Error("ffmpeg falhou, código " + code)));
  });
  // A spawn error can arrive before the consumer finishes reading stdout.
  done.catch(() => {});
  if (input) {
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  }
  return {child, done};
}

async function encode(pcm) {
  // The receipt covers the full WebM. Suppress random muxer identifiers so a
  // restarted CLI can reproduce the original bytes with the same FFmpeg build.
  const {child, done} = ffmpeg(["-f", "s16le", "-ac", "1", "-ar", "16000", "-i", "pipe:0",
                                "-c:a", "libopus", "-b:a", "24k", "-fflags", "+bitexact",
                                "-flags:a", "+bitexact", "-f", "webm", "pipe:1"], pcm);
  const output = [];
  for await (const block of child.stdout) output.push(block);
  await done;
  return Buffer.concat(output).toString("base64");
}

async function post(event, secret) {
  const localPort = process.env.HERMES_MEETING_LOCAL_PORT;
  if (localPort && !/^\d{1,5}$/.test(localPort)) throw new Error("Porta local inválida");
  const endpoint = localPort ? new URL("/webhooks/meeting-chunk", "http://127.0.0.1:" + localPort) : webhook;
  for (let attempt = 0; ; attempt++) {
    try {
      await sendEvent(event, secret, fetch, endpoint);
      return;
    } catch (error) {
      if (error instanceof MeetingDeleted || attempt >= 5) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt));
    }
  }
}

async function main() {
  const {values, positionals} = parseArgs({allowPositionals: true, options: {
    board: {type: "string", default: "personal"}, domain: {type: "string", default: "personal"},
    title: {type: "string"}, "meeting-id": {type: "string"}, "started-at": {type: "string"},
    help: {type: "boolean"},
  }});
  if (values.help || positionals.length !== 1) {
    console.log("node ingest.mjs [--board work-cliente --domain work] [--title nome] [--meeting-id id --started-at ISO] arquivo");
    if (!values.help) process.exitCode = 2;
    return;
  }
  const file = positionals[0], secret = process.env.HERMES_WEBHOOK_MEETING_SECRET;
  if (!secret) throw new Error("Defina HERMES_WEBHOOK_MEETING_SECRET");
  validateBoard(values.board, values.domain);
  await access(file);
  const meeting = {meeting_id: values["meeting-id"] || crypto.randomUUID(),
    title: values.title || basename(file), domain: values.domain, project_board: values.board,
    started_at: new Date(values["started-at"] || Date.now()).toISOString()};
  console.log("Reunião", meeting.meeting_id, meeting.started_at);
  const {child, done} = ffmpeg(["-i", file, "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1"]);
  let seq = 0;
  try {
    for await (const {data, offset} of pcmWindows(child.stdout)) {
      const audio = await encode(data);
      if (!seq) await post({...meeting, event: "start", seq: -1}, secret);
      await post({...meeting, event: "chunk", seq, offset_ms: offset, overlap_ms: seq ? 1000 : 0,
        duration_ms: Math.max(1, Math.round(data.length / bytesPerMs)), mime_type: mimeType,
        audio_b64: audio, speaker_hint: "Participante", participants: []}, secret);
      seq++;
    }
    await done;
    if (!seq) throw new Error("Arquivo sem áudio");
    await post({...meeting, event: "end", seq}, secret);
  } finally {
    if (child.exitCode === null) child.kill();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
