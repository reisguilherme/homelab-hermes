import assert from "node:assert/strict";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import {
  jobName,
  requireKanbanAuth,
  transition,
  updateRelease,
} from "./promote-meetings.mjs";

const blank =
  "apiVersion: kustomize.config.k8s.io/v1alpha1\nkind: Component\nnamespace: spoke-hermes\n";
function refs(a, b) {
  return [
    "ghcr.io/reisguilherme/hermes-agent@sha256:" + a.repeat(64),
    "ghcr.io/reisguilherme/hermes-kanban-ui@sha256:" + b.repeat(64),
  ];
}
const first = refs("a", "b"),
  second = refs("c", "d");
function cleanTemp(directory) {
  const target = realpathSync(directory);
  assert.equal(
    dirname(target).toLowerCase(),
    realpathSync(tmpdir()).toLowerCase(),
  );
  assert.match(basename(target), /^hermes-release-(?:lock-)?[a-zA-Z0-9]+$/);
  rmSync(target, { recursive: true, force: true });
}
function completed([runtime, ui]) {
  return {
    metadata: { name: jobName(runtime, ui), namespace: "spoke-hermes" },
    status: { conditions: [{ type: "Complete", status: "True" }] },
    spec: {
      template: {
        spec: {
          imagePullSecrets: [{ name: "hermes-ghcr" }],
          initContainers: [
            { name: "check-ui", image: ui, imagePullPolicy: "Always" },
          ],
          containers: [
            { name: "warm-model", image: runtime, imagePullPolicy: "Always" },
          ],
        },
      },
    },
  };
}
test("rejects incomplete, missing or mismatched Jobs without mutating the component", () => {
  const staged = transition(blank, "preflight", ...first);
  assert.equal(transition(staged, "preflight", ...first), staged);
  assert.throws(() => transition(staged, "promote", ...first, () => ({})));
  const failed = completed(first);
  failed.status.conditions = [{ type: "Failed", status: "True" }];
  assert.throws(() => transition(staged, "promote", ...first, () => failed));
  const wrongImage = completed(first);
  wrongImage.spec.template.spec.containers[0].image = second[0];
  assert.throws(() =>
    transition(staged, "promote", ...first, () => wrongImage),
  );
  assert.throws(() =>
    transition(staged, "promote", ...second, () => completed(second)),
  );
  assert.throws(() => transition(blank, "preflight", first[1], first[0]));
  assert.throws(() => transition(blank, "preflight", first[0], "nginx:latest"));
});
test("promotion requires an anonymous HTTPS HEAD with the Kanban Basic challenge and no redirect", async () => {
  const basic = { "WWW-Authenticate": 'Basic realm="Kanban"' };
  const challenge = async (url, options) => {
    assert.equal(url, "https://kanban.greis.dev.br/");
    assert.equal(options.method, "HEAD");
    assert.equal(options.redirect, "manual");
    assert.equal(options.credentials, "omit");
    assert.equal(options.cache, "no-store");
    assert.equal(options.headers, undefined);
    assert.ok(options.signal instanceof AbortSignal);
    return new Response(null, { status: 401, headers: basic });
  };
  await requireKanbanAuth(challenge);
  for (const [status, headers] of [
    [200, basic],
    [302, { ...basic, location: "/signin" }],
    [403, basic],
    [401, {}],
    [401, { "WWW-Authenticate": 'Bearer realm="Kanban"' }],
    [401, { "WWW-Authenticate": 'Basic realm="Other"' }],
    [401, { ...basic, location: "/signin" }],
  ]) {
    await assert.rejects(
      requireKanbanAuth(
        async () => new Response(null, { status, headers }),
      ),
      /401.*Kanban/,
    );
  }
});
test("failed or competing writers leave the original release intact", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "hermes-release-lock-"));
  try {
    const path = join(tmp, "kustomization.yaml");
    writeFileSync(path, blank);
    await updateRelease(path, "preflight", ...first);
    const staged = readFileSync(path, "utf8");
    await assert.rejects(
      updateRelease(path, "promote", ...first, () => {
        throw Error("offline");
      }),
    );
    assert.equal(readFileSync(path, "utf8"), staged);
    await assert.rejects(
      updateRelease(
        path,
        "promote",
        ...first,
        () => completed(first),
        () => {
          throw Error("Desafio do Kanban indisponível");
        },
      ),
    );
    assert.equal(readFileSync(path, "utf8"), staged);
    let finish;
    const pending = updateRelease(
      path,
      "promote",
      ...first,
      () => completed(first),
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await assert.rejects(updateRelease(path, "preflight", ...second), {
      code: "EEXIST",
    });
    assert.equal(readFileSync(path, "utf8"), staged);
    finish();
    await pending;
  } finally {
    cleanTemp(tmp);
  }
});
test("real render keeps active images, custom suffix and auth boundary while staging another pair", () => {
  const temp = mkdtempSync(join(tmpdir(), "hermes-release-"));
  try {
    cpSync(new URL("../kubernetes", import.meta.url), temp, {
      recursive: true,
    });
    const rootPath = join(temp, "kustomization.yaml");
    const root =
      readFileSync(rootPath, "utf8") +
      '\n# operator-owned suffix\ncommonAnnotations:\n  cutover.example/test: "keep"\n';
    writeFileSync(rootPath, root);
    const release = join(temp, "release", "kustomization.yaml");
    const render = (source) => {
      writeFileSync(release, source);
      const docs = execFileSync("kubectl", ["kustomize", temp], {
        encoding: "utf8",
      })
        .replaceAll("\r", "")
        .split(/^---\s*$/m);
      return (kind, name) =>
        docs.find(
          (doc) =>
            doc.includes("kind: " + kind + "\n") &&
            doc.includes("  name: " + name + "\n"),
        );
    };
    const inactive = render(blank);
    const initialPod = inactive("Deployment", "hermes-agent");
    assert.ok(initialPod);
    assert.equal(inactive("Job", jobName(...first)), undefined);
    const staging = transition(blank, "preflight", ...first);
    let get = render(staging);
    const job = get("Job", jobName(...first));
    assert.equal(get("Deployment", "hermes-agent"), initialPod);
    assert.ok(job.includes(first[0]) && job.includes(first[1]));
    assert.equal((job.match(/imagePullPolicy: Always/g) || []).length, 2);
    assert.match(job, /claimName: hermes-data/);
    assert.match(job, /name: hermes-ghcr/);
    assert.match(job, /runAsUser: 10000/);
    assert.match(job, /kubernetes.io\/hostname/);
    assert.ok(!get("Deployment", "hermes-agent").includes(first[0]));
    const active = transition(staging, "promote", ...first, () =>
      completed(first),
    );
    assert.equal(
      transition(active, "promote", ...first, () =>
        assert.fail("active Job retired"),
      ),
      active,
    );
    const custom =
      active +
      "\npatches:\n  - target: {kind: Namespace, name: spoke-hermes}\n    patch: |-\n      - {op: add, path: /metadata/labels/custom, value: keep}\n";
    const next = transition(custom, "preflight", ...second);
    get = render(next);
    assert.ok(get("Deployment", "hermes-agent").includes(first[0]));
    assert.ok(!get("Deployment", "hermes-agent").includes(second[0]));
    assert.ok(get("Job", jobName(...second)).includes(second[0]));
    assert.match(get("Namespace", "spoke-hermes"), /custom: keep/);
    get = render(
      transition(next, "promote", ...second, () => completed(second)),
    );
    const pod = get("Deployment", "hermes-agent");
    // The dashboard must have both native credentials. The proxy gets just
    // the htpasswd projection, never the dashboard password or API keys.
    for (const key of ["USERNAME", "PASSWORD"]) {
      assert.match(
        pod,
        new RegExp(
          "name: HERMES_DASHBOARD_BASIC_AUTH_" + key +
          "\\s+valueFrom:\\s+secretKeyRef:\\s+key: ROOT_" + key +
          "\\s+name: hermes-secrets(?!\\s+optional: true)",
        ),
      );
    }
    assert.doesNotMatch(pod, /secretRef:\s+name: hermes-secrets/);
    assert.match(pod, /key: OPENAI_API_KEY\s+name: hermes-secrets/);
    assert.match(pod, /key: ARR_MCP_HERMES_TOKEN\s+name: hermes-secrets/);
    assert.match(pod, /mountPath: \/run\/kanban-auth\s+name: kanban-auth\s+readOnly: true/);
    assert.match(pod, /name: kanban-auth\s+secret:\s+defaultMode: 292\s+items:\s+- key: KANBAN_HTPASSWD\s+path: htpasswd\s+secretName: hermes-secrets/);
    const images = [...pod.matchAll(/^\s*(?:- )?image: (\S+)$/gm)].map(
      (m) => m[1],
    );
    assert.deepEqual(
      images.sort(),
      [...Array(5).fill(second[0]), second[1]].sort(),
    );
    assert.ok(
      pod.indexOf("name: prepare-hermes-state") <
        pod.indexOf("name: prepare-meetings"),
    );
    assert.equal(get("Job", jobName(...second)), undefined);
    assert.match(get("Namespace", "spoke-hermes"), /custom: keep/);
    assert.match(pod, /cutover.example\/test: keep/);
    assert.match(
      get("Ingress", "hermes-ingress"),
      /spoke-hermes-hub-only@kubernetescrd/,
    );
    assert.match(
      get("Ingress", "hermes-ingress"),
      /path: \/webhooks\/meeting-chunk\n\s+pathType: Exact/,
    );
    assert.match(get("Middleware", "hub-only"), /172\.28\.64\.100\/32/);
    assert.doesNotMatch(
      get("Service", "hermes-agent"),
      /NodePort|LoadBalancer|externalIPs/,
    );
    assert.equal(readFileSync(rootPath, "utf8"), root);
  } finally {
    cleanTemp(temp);
  }
});
