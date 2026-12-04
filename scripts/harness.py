"""Render the viewer outside VS Code and take screenshots (development check).

    python scripts/harness.py <repo-root> <out-dir> [--dark]

Builds a page that loads media/main.js with a fake VS Code API, feeds it the repo's
.code-atlas/atlas.json and narrative.json, answers snippet requests from the real files,
then screenshots: overview, a component, a step with code open, the facts tab, and the
no-narrative fallback.
"""
import json
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent.parent
root = Path(sys.argv[1]).resolve()
out = Path(sys.argv[2])
dark = "--dark" in sys.argv
out.mkdir(parents=True, exist_ok=True)

atlas = json.loads((root / ".code-atlas/atlas.json").read_text("utf-8"))
nar_path = root / ".code-atlas/narrative.json"
narrative = json.loads(nar_path.read_text("utf-8")) if nar_path.exists() else None

theme = {
    "--vscode-editor-background": "#1f1f1f" if dark else "#ffffff",
    "--vscode-editor-foreground": "#cccccc" if dark else "#3b3b3b",
    "--vscode-descriptionForeground": "#9d9d9d" if dark else "#717171",
    "--vscode-panel-border": "#3c3c3c" if dark else "#e5e5e5",
    "--vscode-sideBar-background": "#181818" if dark else "#f8f8f8",
    "--vscode-textLink-foreground": "#4daafc" if dark else "#005fb8",
    "--vscode-focusBorder": "#0078d4",
    "--vscode-button-background": "#0078d4",
    "--vscode-textCodeBlock-background": "#2b2b2b" if dark else "#f3f3f3",
    "--vscode-widget-border": "#313131" if dark else "#e5e5e5",
}
style = ":root{" + ";".join(f"{k}:{v}" for k, v in theme.items()) + "}"
html = f"""<!DOCTYPE html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="file://{HERE}/media/main.css"><style>{style}</style></head>
<body><div id="app"></div>
<script>
window.__sent = [];
window.acquireVsCodeApi = () => ({{ postMessage: (m) => window.__sent.push(m), getState: () => null, setState: () => {{}} }});
</script>
<script src="file://{HERE}/media/main.js"></script></body></html>"""
page_path = out / "harness.html"
page_path.write_text(html, "utf-8")


def snippet(ref):
    lines = (root / ref["file"]).read_text("utf-8", "replace").splitlines()
    s = max(1, ref.get("start") or 1)
    e = min(len(lines), ref.get("end") or s + 60, s + 399)
    return {"lines": lines[s - 1:e], "start": s, "end": e, "total": len(lines)}


def pump(page):
    """Answer the snippet requests the page made."""
    sent = page.evaluate("window.__sent.splice(0)")
    for m in sent:
        if m.get("type") == "getSnippet":
            page.evaluate("m => window.postMessage(m, '*')", {"type": "snippet", "id": m["id"], **snippet(m["ref"])})
    page.wait_for_timeout(150)


with sync_playwright() as p:
    b = p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--allow-file-access-from-files"])
    page = b.new_page(viewport={"width": 1440, "height": 1000}, device_scale_factor=1)
    page.goto(f"file://{page_path}")
    data = {"type": "data", "atlas": atlas, "narrative": narrative, "root": str(root), "provider": "Claude Code CLI"}
    page.evaluate("d => window.postMessage(d, '*')", data)
    page.wait_for_timeout(300)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.screenshot(path=str(out / "1-overview.png"), full_page=True)
    if narrative and narrative.get("components"):
        comp = narrative["components"][2] if len(narrative["components"]) > 2 else narrative["components"][0]
        page.evaluate(f"window.__codeAtlas.nav('comp:{comp['id']}')")
        page.wait_for_timeout(200)
        page.screenshot(path=str(out / "2-component.png"), full_page=True)
        step = comp["steps"][2] if len(comp["steps"]) > 2 else comp["steps"][0]
        page.evaluate(f"window.__codeAtlas.nav('step:{comp['id']}:{step['id']}')")
        page.wait_for_timeout(200)
        page.click("[data-snip]")
        pump(page)
        page.screenshot(path=str(out / "3-step.png"), full_page=True)
    page.click("[data-tab=facts]")
    page.wait_for_timeout(200)
    page.screenshot(path=str(out / "4-facts.png"), full_page=False)
    page.evaluate("d => window.postMessage(d, '*')", dict(data, narrative=None))
    page.evaluate("window.__codeAtlas.nav('overview')")
    page.wait_for_timeout(200)
    page.screenshot(path=str(out / "5-no-narrative.png"), full_page=True)
    print("errors:", errors or "none")
    b.close()
