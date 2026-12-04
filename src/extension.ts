import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { askApi, askCli, extractJson, fillTemplate, Provider, providerLabel, readPrompt, resolveProvider, SECRET_KEY } from "./claude";
import { analyser } from "./python";

const DIR = ".code-atlas";

// ------------------------------------------------------------------------------------------------
// workspace helpers
// ------------------------------------------------------------------------------------------------
async function pickRoot(): Promise<string | undefined> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0) {
    vscode.window.showWarningMessage("Code Atlas: hãy mở một thư mục dự án trước (File → Open Folder).");
    return undefined;
  }
  if (folders.length === 1) return folders[0].uri.fsPath;
  const active = vscode.window.activeTextEditor?.document.uri;
  const own = active && vscode.workspace.getWorkspaceFolder(active);
  const pick = await vscode.window.showQuickPick(
    folders.map((f) => ({ label: f.name, description: f.uri.fsPath, f })),
    { placeHolder: "Phân tích thư mục nào?", ...(own ? { activeItem: undefined } : {}) }
  );
  return pick?.f.uri.fsPath;
}

const p = (root: string, name: string) => path.join(root, DIR, name);
const readJson = (file: string) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null);

function lang(): string {
  return vscode.workspace.getConfiguration("codeAtlas").get<string>("language") === "en" ? "English" : "Vietnamese (tiếng Việt)";
}

// ------------------------------------------------------------------------------------------------
// steps of the workflow
// ------------------------------------------------------------------------------------------------
async function analyze(ctx: vscode.ExtensionContext, root: string): Promise<void> {
  const exclude = vscode.workspace.getConfiguration("codeAtlas").get<string[]>("exclude") ?? [];
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "Code Atlas: đang phân tích code…", cancellable: true },
    async (_prog, token) => {
      const r = await analyser(ctx, ["analyze", root, ...(exclude.length ? ["--exclude", ...exclude] : [])], root, token);
      if (r.code !== 0) throw new Error(r.stderr || r.stdout || "analyser failed");
      if (fs.existsSync(p(root, "narrative.json"))) await check(ctx, root, false);
    }
  );
}

async function check(ctx: vscode.ExtensionContext, root: string, notify = true): Promise<any> {
  const r = await analyser(ctx, ["check", root], root);
  if (r.code !== 0) throw new Error(r.stderr || r.stdout);
  const report = JSON.parse(r.stdout.split("\n")[0]);
  if (notify) {
    const msg = `Code Atlas: ${report.refs_ok} trích dẫn đúng, ${report.refs_fixed} đã sửa số dòng, ${report.problems} lỗi.`;
    report.problems ? vscode.window.showWarningMessage(msg) : vscode.window.showInformationMessage(msg);
  }
  return report;
}

async function generateNarrative(ctx: vscode.ExtensionContext, root: string): Promise<boolean> {
  if (!fs.existsSync(p(root, "atlas.json"))) await analyze(ctx, root);
  const provider = await resolveProvider(ctx.secrets);
  const prompt = fillTemplate(readPrompt(ctx, "narrative.md"), { LANGUAGE: lang() });
  fs.writeFileSync(p(root, "NARRATIVE_PROMPT.md"), prompt, "utf8");

  if (provider === "manual") {
    const digest = fs.readFileSync(p(root, "atlas.digest.md"), "utf8");
    const full = `${prompt}\n\nYou cannot write files here: reply with the JSON only.\n\n---\n# atlas.digest.md\n\n${digest}`;
    await vscode.env.clipboard.writeText(full);
    const choice = await vscode.window.showInformationMessage(
      "Code Atlas: đã chép prompt (kèm atlas.digest.md) vào clipboard. Dán vào Claude, đợi trả lời, chép phần JSON rồi bấm “Nhập từ clipboard”. " +
        "Nếu Claude có quyền đọc thư mục dự án (Claude Code, Cowork), hãy đưa nó file .code-atlas/NARRATIVE_PROMPT.md thay vì dán.",
      "Nhập từ clipboard",
      "Mở prompt"
    );
    if (choice === "Mở prompt") await vscode.window.showTextDocument(vscode.Uri.file(p(root, "NARRATIVE_PROMPT.md")));
    if (choice === "Nhập từ clipboard") return importNarrative(ctx, root);
    return false;
  }

  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Code Atlas: Claude đang đọc code và viết diễn giải (${providerLabel(provider)}), có thể mất vài phút…`, cancellable: true },
    async (_prog, token) => {
      if (provider === "claude-cli") {
        await askCli("Follow the instructions in .code-atlas/NARRATIVE_PROMPT.md exactly. Start by reading .code-atlas/atlas.digest.md.", {
          cwd: root,
          agentic: true,
          token,
        });
        if (!fs.existsSync(p(root, "narrative.json"))) throw new Error("Claude chạy xong nhưng không thấy .code-atlas/narrative.json.");
      } else {
        const digest = fs.readFileSync(p(root, "atlas.digest.md"), "utf8");
        const readme = readJson(p(root, "atlas.json"))?.readme?.text ?? "";
        const text = await askApi(
          ctx.secrets,
          `${prompt}\n\nYou cannot read files or write files here: everything you get is below. Reply with the JSON object only.\n\n---\n# README\n\n${readme}\n\n---\n# atlas.digest.md\n\n${digest}`,
          32000,
          token
        );
        fs.writeFileSync(p(root, "narrative.json"), JSON.stringify(extractJson(text), null, 1), "utf8");
      }
      await check(ctx, root);
      return true;
    }
  );
}

async function importNarrative(ctx: vscode.ExtensionContext, root: string): Promise<boolean> {
  const text = await vscode.env.clipboard.readText();
  let obj: any;
  try {
    obj = extractJson(text);
  } catch (e: any) {
    vscode.window.showErrorMessage(`Code Atlas: clipboard không chứa JSON hợp lệ (${e.message}).`);
    return false;
  }
  if (!Array.isArray(obj.components)) {
    vscode.window.showErrorMessage("Code Atlas: JSON thiếu trường “components”.");
    return false;
  }
  fs.mkdirSync(path.join(root, DIR), { recursive: true });
  fs.writeFileSync(p(root, "narrative.json"), JSON.stringify(obj, null, 1), "utf8");
  await check(ctx, root);
  return true;
}

// ------------------------------------------------------------------------------------------------
// "Ask Claude" from the viewer
// ------------------------------------------------------------------------------------------------
interface Ref {
  file: string;
  start?: number;
  end?: number;
  symbol?: string;
}

/** Absolute path of a repository file; refuses anything that escapes the workspace folder. */
function inside(root: string, rel: string): string {
  const full = path.resolve(root, rel);
  const r = path.resolve(root) + path.sep;
  if (!full.startsWith(r)) throw new Error(`Đường dẫn ngoài thư mục dự án: ${rel}`);
  return full;
}

function snippet(root: string, ref: Ref, maxLines = 400): { lines: string[]; start: number; end: number; total: number } {
  const full = inside(root, ref.file);
  const all = fs.readFileSync(full, "utf8").split(/\r?\n/);
  const start = Math.max(1, ref.start ?? 1);
  const end = Math.min(all.length, ref.end ?? start + 60, start + maxLines - 1);
  return { lines: all.slice(start - 1, end), start, end, total: all.length };
}

async function ask(ctx: vscode.ExtensionContext, root: string, msg: any): Promise<string> {
  const provider = await resolveProvider(ctx.secrets);
  let context = `## Documentation of this scope\n\n\`\`\`json\n${JSON.stringify(msg.context ?? {}, null, 1).slice(0, 20000)}\n\`\`\`\n`;
  if (msg.facts) context += `\n## Facts from the code\n\n${String(msg.facts).slice(0, 15000)}\n`;
  let budget = 60000;
  for (const r of (msg.refs ?? []) as Ref[]) {
    try {
      const s = snippet(root, r, 300);
      const body = s.lines.map((l, i) => `${String(s.start + i).padStart(5)}  ${l}`).join("\n");
      if (body.length > budget) break;
      budget -= body.length;
      context += `\n## ${r.file} lines ${s.start}-${s.end}${r.symbol ? ` (${r.symbol})` : ""}\n\n\`\`\`\n${body}\n\`\`\`\n`;
    } catch {
      /* missing file: skip */
    }
  }
  const prompt = fillTemplate(readPrompt(ctx, "suggest.md"), {
    LANGUAGE: lang(),
    SCOPE: String(msg.scope ?? "the whole system"),
    QUESTION: String(msg.question || "Gợi ý cách tối ưu hoặc thiết kế lại phần này."),
    CONTEXT: context,
  });
  if (provider === "manual") {
    await vscode.env.clipboard.writeText(prompt);
    return "**Chế độ thủ công:** prompt (kèm code) đã được chép vào clipboard. Dán vào Claude để nhận gợi ý.\n\nMuốn trả lời ngay tại đây: cài Claude Code CLI (lệnh `claude`) hoặc lưu Anthropic API key.";
  }
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: "Code Atlas: đang hỏi Claude…", cancellable: false },
    () => (provider === "claude-cli" ? askCli(prompt, { cwd: root, agentic: false, timeoutMs: 600_000 }) : askApi(ctx.secrets, prompt, 4000))
  );
}

// ------------------------------------------------------------------------------------------------
// the viewer panel
// ------------------------------------------------------------------------------------------------
class AtlasPanel {
  static current: AtlasPanel | undefined;
  private disposables: vscode.Disposable[] = [];

  static async show(ctx: vscode.ExtensionContext, root: string) {
    if (AtlasPanel.current && AtlasPanel.current.root === root) {
      AtlasPanel.current.panel.reveal();
      await AtlasPanel.current.push();
      return;
    }
    AtlasPanel.current?.panel.dispose();
    const panel = vscode.window.createWebviewPanel("codeAtlas", `Code Atlas · ${path.basename(root)}`, vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.file(ctx.asAbsolutePath("media"))],
    });
    AtlasPanel.current = new AtlasPanel(ctx, panel, root);
  }

  private constructor(private ctx: vscode.ExtensionContext, readonly panel: vscode.WebviewPanel, readonly root: string) {
    panel.iconPath = vscode.Uri.file(ctx.asAbsolutePath("media/icon.svg"));
    panel.webview.html = this.html();
    panel.onDidDispose(() => this.dispose(), null, this.disposables);
    panel.webview.onDidReceiveMessage((m) => this.onMessage(m), null, this.disposables);
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, `${DIR}/narrative.json`));
    watcher.onDidChange(() => this.push(), null, this.disposables);
    watcher.onDidCreate(() => this.push(), null, this.disposables);
    this.disposables.push(watcher);
  }

  dispose() {
    AtlasPanel.current = undefined;
    this.disposables.forEach((d) => d.dispose());
  }

  async push() {
    const atlas = readJson(p(this.root, "atlas.json"));
    const narrative = readJson(p(this.root, "narrative.json"));
    const provider = await resolveProvider(this.ctx.secrets);
    this.panel.webview.postMessage({ type: "data", atlas, narrative, root: this.root, provider: providerLabel(provider as Provider) });
  }

  private async onMessage(m: any) {
    const reply = (x: any) => this.panel.webview.postMessage(x);
    try {
      switch (m.type) {
        case "ready":
          await this.push();
          break;
        case "openFile": {
          const doc = await vscode.workspace.openTextDocument(inside(this.root, m.file));
          const start = Math.max(0, (m.start ?? 1) - 1);
          const end = Math.max(start, (m.end ?? m.start ?? 1) - 1);
          const ed = await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: true });
          const range = new vscode.Range(start, 0, end, doc.lineAt(Math.min(end, doc.lineCount - 1)).text.length);
          ed.selection = new vscode.Selection(range.start, range.end);
          ed.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
          break;
        }
        case "getSnippet": {
          const s = snippet(this.root, m.ref);
          reply({ type: "snippet", id: m.id, ...s });
          break;
        }
        case "ask": {
          reply({ type: "answer", id: m.id, pending: true });
          const text = await ask(this.ctx, this.root, m);
          reply({ type: "answer", id: m.id, markdown: text });
          break;
        }
        case "analyze":
          await analyze(this.ctx, this.root);
          await this.push();
          break;
        case "generate":
          if (await generateNarrative(this.ctx, this.root)) await this.push();
          break;
        case "import":
          if (await importNarrative(this.ctx, this.root)) await this.push();
          break;
        case "check":
          await check(this.ctx, this.root);
          await this.push();
          break;
      }
    } catch (e: any) {
      const text = e?.message ?? String(e);
      if (m.type === "ask") reply({ type: "answer", id: m.id, error: text });
      else vscode.window.showErrorMessage(`Code Atlas: ${text}`);
    }
  }

  private html(): string {
    const w = this.panel.webview;
    const media = (f: string) => w.asWebviewUri(vscode.Uri.file(this.ctx.asAbsolutePath(path.join("media", f))));
    const nonce = Array.from({ length: 24 }, () => Math.floor(Math.random() * 36).toString(36)).join("");
    return `<!DOCTYPE html>
<html lang="vi"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${w.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${w.cspSource} data:;">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${media("main.css")}">
<title>Code Atlas</title></head>
<body><div id="app"><p class="muted pad">Đang tải…</p></div>
<script nonce="${nonce}" src="${media("main.js")}"></script></body></html>`;
  }
}

// ------------------------------------------------------------------------------------------------
// activation
// ------------------------------------------------------------------------------------------------
class EmptyTree implements vscode.TreeDataProvider<never> {
  getTreeItem(): vscode.TreeItem {
    throw new Error("empty");
  }
  getChildren(): never[] {
    return [];
  }
}

export function activate(ctx: vscode.ExtensionContext) {
  const guard = (fn: (root: string) => Promise<unknown>) => async () => {
    const root = await pickRoot();
    if (!root) return;
    try {
      await fn(root);
    } catch (e: any) {
      vscode.window.showErrorMessage(`Code Atlas: ${e?.message ?? e}`);
    }
  };
  ctx.subscriptions.push(
    vscode.window.registerTreeDataProvider("codeAtlas.home", new EmptyTree()),
    vscode.commands.registerCommand(
      "codeAtlas.open",
      guard(async (root) => {
        if (!fs.existsSync(p(root, "atlas.json"))) await analyze(ctx, root);
        await AtlasPanel.show(ctx, root);
      })
    ),
    vscode.commands.registerCommand(
      "codeAtlas.analyze",
      guard(async (root) => {
        await analyze(ctx, root);
        if (AtlasPanel.current?.root === root) await AtlasPanel.current.push();
        else await AtlasPanel.show(ctx, root);
      })
    ),
    vscode.commands.registerCommand(
      "codeAtlas.generateNarrative",
      guard(async (root) => {
        if (await generateNarrative(ctx, root)) await AtlasPanel.show(ctx, root);
      })
    ),
    vscode.commands.registerCommand(
      "codeAtlas.importNarrative",
      guard(async (root) => {
        if (await importNarrative(ctx, root)) await AtlasPanel.show(ctx, root);
      })
    ),
    vscode.commands.registerCommand(
      "codeAtlas.checkNarrative",
      guard(async (root) => {
        await check(ctx, root);
        await AtlasPanel.current?.push();
      })
    ),
    vscode.commands.registerCommand("codeAtlas.setApiKey", async () => {
      const key = await vscode.window.showInputBox({ prompt: "Anthropic API key (lưu trong Secret Storage của VS Code)", password: true, ignoreFocusOut: true });
      if (key) {
        await ctx.secrets.store(SECRET_KEY, key.trim());
        vscode.window.showInformationMessage("Code Atlas: đã lưu API key.");
      }
    })
  );
}

export function deactivate() {}
