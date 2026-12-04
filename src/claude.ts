// Three ways to reach Claude: Claude Code CLI (uses the person's Claude plan), the Anthropic API
// (API key in VS Code secret storage), or manual copy/paste through the clipboard.
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { run } from "./python";

export type Provider = "claude-cli" | "anthropic-api" | "manual";
export const SECRET_KEY = "codeAtlas.anthropicApiKey";

function cfg() {
  return vscode.workspace.getConfiguration("codeAtlas");
}

const isWin = process.platform === "win32";

export async function cliAvailable(): Promise<boolean> {
  const cli = cfg().get<string>("claudeCliPath") || "claude";
  try {
    const r = await run(cli, ["--version"], { timeoutMs: 20_000, shell: isWin });
    return r.code === 0;
  } catch {
    return false;
  }
}

export async function resolveProvider(secrets: vscode.SecretStorage): Promise<Provider> {
  const p = cfg().get<string>("claudeProvider") || "auto";
  if (p !== "auto") return p as Provider;
  if (await cliAvailable()) return "claude-cli";
  if (await secrets.get(SECRET_KEY)) return "anthropic-api";
  return "manual";
}

export function providerLabel(p: Provider): string {
  return { "claude-cli": "Claude Code CLI", "anthropic-api": "Anthropic API", manual: "thủ công (clipboard)" }[p];
}

/** Claude Code in print mode. `agentic` lets it read the repo and write files in `cwd`. */
export async function askCli(prompt: string, opts: { cwd: string; agentic: boolean; token?: vscode.CancellationToken; timeoutMs?: number }): Promise<string> {
  const cli = cfg().get<string>("claudeCliPath") || "claude";
  // pass --model only when the person set one explicitly; otherwise the CLI uses its own default
  const m = cfg().inspect<string>("model");
  const model = m?.workspaceFolderValue ?? m?.workspaceValue ?? m?.globalValue;
  const args = ["-p"];
  if (opts.agentic) {
    // read-only tools + writing inside .code-atlas only
    args.push("--allowedTools", "Read", "Grep", "Glob", "Write(.code-atlas/**)", "Edit(.code-atlas/**)");
  }
  if (model) args.push("--model", model);
  // the prompt goes through stdin: no command-line length or quoting limits (Windows)
  const r = await run(cli, args, { cwd: opts.cwd, input: prompt, timeoutMs: opts.timeoutMs ?? 1_800_000, token: opts.token, shell: isWin });
  if (r.code !== 0) {
    throw new Error(`Claude Code CLI lỗi (mã ${r.code}): ${(r.stderr || r.stdout).slice(0, 800)}`);
  }
  return r.stdout.trim();
}

export async function askApi(secrets: vscode.SecretStorage, prompt: string, maxTokens: number, token?: vscode.CancellationToken): Promise<string> {
  const key = await secrets.get(SECRET_KEY);
  if (!key) throw new Error("Chưa có API key. Chạy lệnh “Code Atlas: Lưu Anthropic API key”.");
  const model = cfg().get<string>("model") || "claude-sonnet-5-5";
  const ctrl = new AbortController();
  const sub = token?.onCancellationRequested(() => ctrl.abort());
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: ctrl.signal,
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model, max_tokens: maxTokens, messages: [{ role: "user", content: prompt }] }),
    });
    const body: any = await res.json();
    if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${body?.error?.message ?? JSON.stringify(body).slice(0, 400)}`);
    return (body.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n").trim();
  } finally {
    sub?.dispose();
  }
}

/** Pull the first JSON object out of a reply (handles ```json fences and leading prose). */
export function extractJson(text: string): any {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fence ? fence[1] : text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("Không tìm thấy JSON trong câu trả lời.");
  return JSON.parse(body.slice(start, end + 1));
}

export function fillTemplate(tpl: string, vars: Record<string, string>): string {
  return tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? "");
}

export function readPrompt(context: vscode.ExtensionContext, name: string): string {
  return fs.readFileSync(context.asAbsolutePath(path.join("prompts", name)), "utf8");
}
