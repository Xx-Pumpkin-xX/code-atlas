// Find a usable Python (>= 3.9) and run the bundled analyser.
import { spawn } from "child_process";
import * as vscode from "vscode";

let cached: string[] | undefined;

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function run(cmd: string, args: string[], opts: { cwd?: string; input?: string; timeoutMs?: number; token?: vscode.CancellationToken; shell?: boolean } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    // with a shell (needed for .cmd shims such as claude.cmd on Windows) node joins args unquoted
    if (opts.shell) args = args.map((a) => (/[\s"()*&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a));
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      shell: opts.shell ?? false,
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
    });
    let stdout = "";
    let stderr = "";
    let done = false;
    const finish = (r: RunResult | Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sub?.dispose();
      r instanceof Error ? reject(r) : resolve(r);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error(`Hết thời gian chờ (${Math.round((opts.timeoutMs ?? 0) / 1000)} s): ${cmd}`));
    }, opts.timeoutMs ?? 120_000);
    const sub = opts.token?.onCancellationRequested(() => {
      child.kill();
      finish(new Error("Đã huỷ."));
    });
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", (e) => finish(e));
    child.on("close", (code) => finish({ code: code ?? -1, stdout, stderr }));
    if (opts.input !== undefined) {
      child.stdin.write(opts.input);
    }
    child.stdin.end();
  });
}

/** Returns [command, ...prefixArgs] for a Python >= 3.9, or throws with a helpful message. */
export async function findPython(): Promise<string[]> {
  const configured = vscode.workspace.getConfiguration("codeAtlas").get<string>("pythonPath")?.trim();
  if (cached && !configured) return cached;
  const candidates: string[][] = configured
    ? [[configured]]
    : process.platform === "win32"
      ? [["py", "-3"], ["python"], ["python3"]]
      : [["python3"], ["python"]];
  for (const c of candidates) {
    try {
      const r = await run(c[0], [...c.slice(1), "-c", "import sys;print('%d.%d'%sys.version_info[:2])"], { timeoutMs: 15_000 });
      const [maj, min] = r.stdout.trim().split(".").map(Number);
      if (r.code === 0 && (maj > 3 || (maj === 3 && min >= 9))) {
        cached = c;
        return c;
      }
    } catch {
      /* try the next one */
    }
  }
  throw new Error(
    "Không tìm thấy Python ≥ 3.9. Cài Python hoặc đặt đường dẫn trong cài đặt `codeAtlas.pythonPath`."
  );
}

export async function analyser(context: vscode.ExtensionContext, args: string[], cwd: string, token?: vscode.CancellationToken): Promise<RunResult> {
  const py = await findPython();
  const script = context.asAbsolutePath("python/atlas.py");
  return run(py[0], [...py.slice(1), script, ...args], { cwd, timeoutMs: 300_000, token });
}
