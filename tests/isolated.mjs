// Runners that deny socket pairs cannot capture spawnSync's default stdout/stderr pipes.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

function capture() {
  const dir = mkdtempSync(join(tmpdir(), "crashdesk-child-"));
  const files = ["stdout", "stderr"].map((name) => join(dir, name));
  const fds = files.map((file) => openSync(file, "w"));
  return {
    dir, stdio: ["ignore", ...fds],
    read: () => files.map((file) => readFileSync(file, "utf8")),
    close() {
      fds.forEach((fd) => closeSync(fd));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function runNode(...args) {
  const output = capture();
  try {
    const result = spawnSync(process.execPath, args, { stdio: output.stdio });
    if (result.error) throw result.error;
    const [stdout, stderr] = output.read();
    return { status: result.status, stdout, stderr };
  } finally {
    output.close();
  }
}

// Only used if local TCP listen is forbidden. Pass real adapter requests to the test Worker.
export async function runPython(command, args, fetchImpl) {
  const output = capture();
  const bridge = fileURLToPath(new URL("./adapter_http.py", import.meta.url));
  const path = (name) => join(output.dir, name);
  const child = spawn(command, ["-IB", bridge, output.dir, ...args], { stdio: output.stdio, timeout: 15000 });
  let failure;
  child.on("error", (error) => { failure = error; });
  try {
    while (child.exitCode === null && !child.signalCode) {
      if (failure) throw failure;
      if (existsSync(path("request"))) {
        const { url, ...init } = JSON.parse(readFileSync(path("request"), "utf8"));
        rmSync(path("request"));
        const response = await fetchImpl(url, init);
        writeFileSync(path("reply.tmp"), JSON.stringify([response.status, await response.text()]));
        renameSync(path("reply.tmp"), path("reply"));
      }
      await delay(2);
    }
    return { code: child.exitCode, output: output.read().join("") };
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill();
    output.close();
  }
}
