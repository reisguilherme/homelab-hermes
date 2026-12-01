import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const namespace = "spoke-hermes";
const statePrefix = "# meetings-release-state ";
const deploymentNames = ["nousresearch/hermes-agent", "kanban-ui"];
const candidateNames = ["preflight-runtime", "preflight-ui"];
const jobTemplate = "meetings-preflight-template";
const portal = "https://auth.greis.dev.br";
const kanbanHost = "https://kanban.greis.dev.br/";

function pair(runtime, ui) {
  for (const [ref, name] of [
    [runtime, "hermes-agent"],
    [ui, "hermes-kanban-ui"],
  ]) {
    const expected = "ghcr.io/reisguilherme/" + name + "@sha256:";
    if (
      typeof ref !== "string" ||
      !ref.startsWith(expected) ||
      !/^[0-9a-f]{64}$/.test(ref.slice(expected.length))
    ) {
      throw new Error("Digest privado inválido para " + name);
    }
  }
  return [runtime, ui];
}
function same(a, b) {
  return !!a && !!b && a[0] === b[0] && a[1] === b[1];
}
export function jobName(runtime, ui) {
  const hash = createHash("sha256")
    .update(pair(runtime, ui).join("\n"))
    .digest("hex")
    .slice(0, 24);
  return "meetings-preflight-" + hash;
}

function parseState(lines) {
  const declarations = lines.filter((line) => line.startsWith(statePrefix));
  if (declarations.length > 1) throw new Error("Estado de release ambíguo");
  if (!declarations.length) return { active: null, preflight: null };
  const state = JSON.parse(declarations[0].slice(statePrefix.length));
  for (const key of ["active", "preflight"]) {
    const value = state[key];
    if (value !== null && (!Array.isArray(value) || value.length !== 2))
      throw new Error("Estado de release inválido");
    if (value) pair(...value);
  }
  return state;
}

function setEntries(lines, key, items) {
  const start = "  # begin managed meetings " + key;
  const stop = "  # end managed meetings " + key;
  const ownedHeader = key + ": # managed meetings list";
  const begin = lines.indexOf(start),
    end = lines.indexOf(stop);
  if (begin !== -1 || end !== -1) {
    if (
      begin < 0 ||
      end <= begin ||
      lines.lastIndexOf(start) !== begin ||
      lines.lastIndexOf(stop) !== end
    ) {
      throw new Error("Bloco de release incompleto em " + key);
    }
    lines.splice(begin, end - begin + 1);
  }
  const headers = lines.flatMap((line, i) =>
    line.startsWith(key + ":") ? [i] : [],
  );
  if (headers.length > 1) throw new Error("Chave Kustomize repetida: " + key);
  let pos = headers[0];
  if (
    pos !== undefined &&
    !new RegExp("^" + key + ":(?:\\s*#.*)?\\s*$").test(lines[pos])
  ) {
    throw new Error("Use uma lista YAML em bloco para " + key);
  }
  if (items.length) {
    if (pos === undefined) {
      pos = lines.length;
      lines.push(ownedHeader);
    }
    lines.splice(pos + 1, 0, start, ...items, stop);
  } else if (pos !== undefined && lines[pos] === ownedHeader) {
    const next = lines
      .slice(pos + 1)
      .find((line) => line.trim() && !line.trimStart().startsWith("#"));
    if (!next || (!/^\s/.test(next) && !next.startsWith("- ")))
      lines.splice(pos, 1);
  }
}

function materialize(source, state) {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source
    .replaceAll("\r\n", "\n")
    .trimEnd()
    .split("\n")
    .filter((line) => !line.startsWith(statePrefix));
  const components = [],
    images = [],
    patches = [];
  function addImages(names, pinned) {
    names.forEach((name, i) => {
      const [image, digest] = pinned[i].split("@");
      images.push(
        "  - name: " + name,
        "    newName: " + image,
        "    digest: " + digest,
      );
    });
  }
  if (state.active) {
    components.push("  - ../meetings");
    addImages(deploymentNames, state.active);
  }
  if (state.preflight) {
    components.push("  - ../meetings-preflight");
    addImages(candidateNames, state.preflight);
    patches.push(
      "  - target: {kind: Job, name: " + jobTemplate + "}",
      "    patch: |-",
      "      - {op: replace, path: /metadata/name, value: " +
        jobName(...state.preflight) +
        "}",
    );
  }
  setEntries(lines, "components", components);
  setEntries(lines, "images", images);
  setEntries(lines, "patches", patches);
  lines.push(statePrefix + JSON.stringify(state));
  return lines.join(eol) + eol;
}

function completedJob(job, refs) {
  const pod = job?.spec?.template?.spec;
  const containers = [
    ...(pod?.containers ?? []),
    ...(pod?.initContainers ?? []),
  ];
  const matches = (name, image) =>
    containers.some(
      (c) =>
        c.name === name && c.image === image && c.imagePullPolicy === "Always",
    );
  return (
    job?.metadata?.name === jobName(...refs) &&
    job?.metadata?.namespace === namespace &&
    !job.metadata.deletionTimestamp &&
    job.status?.conditions?.some(
      (c) => c.type === "Complete" && c.status === "True",
    ) &&
    !job.status?.conditions?.some(
      (c) => c.type === "Failed" && c.status === "True",
    ) &&
    pod?.imagePullSecrets?.some((secret) => secret.name === "hermes-ghcr") &&
    matches("warm-model", refs[0]) &&
    matches("check-ui", refs[1])
  );
}

export async function requireSso(fetchImpl = fetch) {
  const answer = await fetchImpl(kanbanHost, {
    method: "HEAD",
    redirect: "manual",
    credentials: "omit",
    cache: "no-store",
    signal: AbortSignal.timeout(10000),
  });
  const location = answer.headers.get("location");
  if (
    ![301, 302, 303, 307, 308].includes(answer.status) ||
    !location ||
    !URL.canParse(location)
  )
    throw new Error("O Hub não redirecionou o acesso anônimo ao Authelia");
  const target = new URL(location);
  if (target.origin !== portal || target.username || target.password)
    throw new Error("Origem inesperada no redirecionamento do Hub");
}

function readJob(name) {
  const result = execFileSync(
    "kubectl",
    [
      "get",
      "job",
      name,
      "-n",
      namespace,
      "-o",
      "json",
      "--request-timeout=10s",
    ],
    { encoding: "utf8", timeout: 15000 },
  );
  return JSON.parse(result);
}

export function transition(source, mode, runtime, ui, getJob = readJob) {
  const refs = pair(runtime, ui);
  const state = parseState(source.replaceAll("\r\n", "\n").split("\n"));
  if (mode === "preflight") {
    if (
      same(state.preflight, refs) ||
      (!state.preflight && same(state.active, refs))
    )
      return source;
    state.preflight = refs;
  } else if (mode === "promote") {
    if (!state.preflight && same(state.active, refs)) return source;
    if (!same(state.preflight, refs))
      throw new Error(
        "Prepare e reconcilie o preflight destes dois digests antes da promoção",
      );
    if (!completedJob(getJob(jobName(...refs)), refs))
      throw new Error(
        "O Job para estes digests ainda não comprovou a conclusão",
      );
    state.active = refs;
    state.preflight = null;
  } else throw new Error("Operação de release inválida");
  return materialize(source, state);
}

export async function updateRelease(
  path,
  mode,
  runtime,
  ui,
  getJob = readJob,
  checkSso = requireSso,
) {
  const lock = path + ".lock";
  let fd;
  try {
    fd = openSync(lock, "wx");
  } catch (error) {
    if (error.code === "EEXIST")
      error.message +=
        ". Outra promoção mantém o lock. Se o processo registrado no arquivo terminou, confira o diff antes de remover apenas o lock e repetir.";
    throw error;
  }
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(fd, String(process.pid));
    const source = readFileSync(path, "utf8");
    const next = transition(source, mode, runtime, ui, getJob);
    if (next === source) return false;
    if (mode === "promote") await checkSso();
    const stage = openSync(temp, "wx");
    try {
      writeFileSync(stage, next);
      fsyncSync(stage);
    } finally {
      closeSync(stage);
    }
    if (readFileSync(path, "utf8") !== source)
      throw new Error(
        "O componente foi editado durante a promoção; execute novamente",
      );
    renameSync(temp, path);
    return true;
  } finally {
    closeSync(fd);
    rmSync(temp, { force: true });
    rmSync(lock);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const args = process.argv.slice(2);
  const mode = args[0] === "--preflight" ? "preflight" : "promote";
  if (mode === "preflight") args.shift();
  if (args.length !== 2)
    throw new Error(
      "Uso: node scripts/promote-meetings.mjs [--preflight] RUNTIME@sha256:... UI@sha256:...",
    );
  const path = fileURLToPath(
    new URL("../kubernetes/release/kustomization.yaml", import.meta.url),
  );
  const changed = await updateRelease(path, mode, ...args);
  console.log(
    changed
      ? "Componente atualizado: kubernetes/release/kustomization.yaml"
      : "Componente já corresponde à revisão solicitada.",
  );
  if (mode === "preflight")
    console.log("Job: " + jobName(...args) + " (spoke-hermes)");
}
