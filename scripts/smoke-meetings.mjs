// Exercise both final images in a disposable network namespace without publishing any port.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

const [runtime, ui] = process.argv.slice(2);
if (!runtime || !ui) throw new Error("Usage: node scripts/smoke-meetings.mjs RUNTIME_IMAGE UI_IMAGE");
const python = "/opt/hermes/.venv/bin/python";
const env = { ...process.env, HERMES_WEBHOOK_MEETING_SECRET: randomBytes(32).toString("hex") };
// Ephemeral test credentials only. Keep the password out of argv and the build context.
env.HERMES_DASHBOARD_BASIC_AUTH_PASSWORD = randomBytes(32).toString("hex");
const passwordHash = execFileSync("openssl", [
  "passwd", "-6", "-salt", "rounds=100000$" + randomBytes(8).toString("hex"), "-stdin",
], { input: env.HERMES_DASHBOARD_BASIC_AUTH_PASSWORD + "\n", encoding: "utf8" }).trim();
if (!passwordHash.startsWith("$6$rounds=100000$")) throw Error("SHA512-crypt unavailable");
const containers = [];
function docker(args, input) {
  const run = spawnSync("docker", args, { input, encoding: "utf8", env });
  if (run.status !== 0) throw new Error(run.stderr || run.stdout || run.error?.message);
  return run.stdout.trim();
}
try {
  const app = docker(["run", "--detach", "--network", "none", "--read-only", "--user", "10000:10000",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--tmpfs", "/tmp",
    "--tmpfs", "/opt/data:rw,mode=0700,uid=10000,gid=10000", "-e", "HERMES_HOME=/opt/data",
    "-e", "HOME=/opt/data", "-e", "HERMES_WEBHOOK_MEETING_SECRET", "--entrypoint", "sh", runtime, "-ec",
    "printf 'plugins: {enabled: []}\\n' > /opt/data/config.yaml && " +
    python + " /opt/homeserver/prepare.py && " + python + " /opt/homeserver/prepare.py && exec " +
    python + " -m uvicorn meetings.app:app --host 127.0.0.1 --port 8644 --no-access-log --no-proxy-headers"]);
  containers.push(app);
  const proxy = docker(["run", "--detach", "--network", "container:" + app, "--read-only", "--tmpfs", "/tmp",
    "--tmpfs", "/run/kanban-auth:rw,mode=0700,uid=101,gid=101",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges", ui]);
  containers.push(proxy);
  docker(["exec", "-i", proxy, "sh", "-ec", "cat > /run/kanban-auth/htpasswd"], "root:" + passwordHash + "\n");
  console.log(docker(["exec", "-i", "-e", "HERMES_DASHBOARD_BASIC_AUTH_USERNAME=root",
    "-e", "HERMES_DASHBOARD_BASIC_AUTH_PASSWORD", app, python, "-"],
    readFileSync(new URL("./smoke-meetings.py", import.meta.url))));
} catch (error) {
  for (const id of containers) {
    const log = spawnSync("docker", ["logs", "--tail", "12", id], { encoding: "utf8" });
    process.stderr.write(log.stderr || "");
  }
  throw error;
} finally {
  for (const id of containers.reverse()) docker(["rm", "-f", "-v", id]);
}
