// Code Atlas viewer (runs inside the VS Code webview; no framework, no network).
// Levels: system overview -> component -> step -> source lines. Second tab: facts from the code.
(function () {
  "use strict";
  const vscode = typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : { postMessage() {}, getState() {}, setState() {} };
  const app = document.getElementById("app");

  let atlas = null;
  let nar = null;
  let root = "";
  let provider = "";
  let files = new Map(); // path -> file facts
  const st = Object.assign({ tab: "system", comp: null, step: null, folder: null, q: "", ioAll: false }, vscode.getState() || {});
  const snippets = new Map(); // key -> {lines,start,end} | "loading"
  const openSnips = new Set();
  const answers = new Map(); // ask id -> {pending|markdown|error}
  let askSeq = 0;

  // ----------------------------------------------------------------------------------------------
  // utils
  // ----------------------------------------------------------------------------------------------
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const save = () => vscode.setState(st);
  const comps = () => (nar && Array.isArray(nar.components) ? nar.components : []);
  const compById = (id) => comps().find((c) => c.id === id);
  const stepById = (c, id) => (c && (c.steps || []).find((s) => s.id === id)) || null;
  const symOf = (file, qual) => {
    const f = files.get(file);
    return f && (f.symbols || []).find((s) => s.qualname === qual);
  };
  const refKey = (r) => `${r.file}:${r.start || 1}-${r.end || ""}`;
  const plural = (n, w) => `${n} ${w}`;

  function trunc(s, n) {
    s = String(s ?? "");
    return s.length > n ? s.slice(0, n - 1) + "…" : s;
  }

  function wrap(text, width, maxLines) {
    const words = String(text ?? "").split(/\s+/).filter(Boolean);
    const lines = [];
    let cur = "";
    let used = 0;
    for (const w of words) {
      if (cur && (cur + " " + w).length > width) {
        lines.push(cur);
        cur = "";
        if (lines.length === maxLines) break;
      }
      cur = cur ? cur + " " + w : w;
      used++;
    }
    if (lines.length < maxLines && cur) lines.push(cur);
    const cut = used < words.length || lines.some((l) => l.length > width);
    if (cut && lines.length) {
      let last = lines[lines.length - 1];
      if (last.length > width - 1) last = last.slice(0, width - 1);
      lines[lines.length - 1] = last.replace(/[\s.,;:…-]+$/, "") + "…";
    }
    return lines.slice(0, maxLines);
  }

  // minimal Markdown for Claude's answers
  function md(src) {
    const out = [];
    const lines = String(src ?? "").replace(/\r/g, "").split("\n");
    let i = 0;
    let list = null;
    const inline = (t) =>
      esc(t)
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
        .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>");
    const closeList = () => {
      if (list) out.push(`</${list}>`);
      list = null;
    };
    while (i < lines.length) {
      const l = lines[i];
      if (/^```/.test(l)) {
        closeList();
        const buf = [];
        i++;
        while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]);
        i++;
        out.push(`<pre class="md-code">${esc(buf.join("\n"))}</pre>`);
        continue;
      }
      let m;
      if ((m = l.match(/^(#{1,4})\s+(.*)/))) {
        closeList();
        out.push(`<h${Math.min(6, m[1].length + 2)}>${inline(m[2])}</h${Math.min(6, m[1].length + 2)}>`);
      } else if ((m = l.match(/^\s*[-*]\s+(.*)/))) {
        if (list !== "ul") {
          closeList();
          out.push("<ul>");
          list = "ul";
        }
        out.push(`<li>${inline(m[1])}</li>`);
      } else if ((m = l.match(/^\s*\d+[.)]\s+(.*)/))) {
        if (list !== "ol") {
          closeList();
          out.push("<ol>");
          list = "ol";
        }
        out.push(`<li>${inline(m[1])}</li>`);
      } else if (!l.trim()) {
        closeList();
      } else {
        closeList();
        out.push(`<p>${inline(l)}</p>`);
      }
      i++;
    }
    closeList();
    return out.join("\n");
  }

  // light syntax colouring for Python and shell
  const KW = new Set("False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield then fi do done case esac function local export set echo".split(" "));
  function highlight(line, lang) {
    const re = /(#.*$)|("""[^]*?"""|'''[^]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(\$\{?[A-Za-z_][A-Za-z0-9_]*\}?)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_][A-Za-z0-9_]*)/g;
    let out = "";
    let last = 0;
    let m;
    while ((m = re.exec(line))) {
      out += esc(line.slice(last, m.index));
      if (m[1]) out += `<span class="tk-c">${esc(m[1])}</span>`;
      else if (m[2]) out += `<span class="tk-s">${esc(m[2])}</span>`;
      else if (m[3] && lang === "shell") out += `<span class="tk-v">${esc(m[3])}</span>`;
      else if (m[3]) out += esc(m[3]);
      else if (m[4]) out += `<span class="tk-n">${esc(m[4])}</span>`;
      else if (m[5]) out += KW.has(m[5]) ? `<span class="tk-k">${m[5]}</span>` : line[re.lastIndex] === "(" ? `<span class="tk-f">${m[5]}</span>` : esc(m[5]);
      last = re.lastIndex;
    }
    return out + esc(line.slice(last));
  }

  // ----------------------------------------------------------------------------------------------
  // graph layout: layered top-down DAG drawn as SVG
  // ----------------------------------------------------------------------------------------------
  function layout(nodes, edges, maxPerRow) {
    // Sugiyama-style: ranks by longest path, virtual nodes on long edges, barycentre ordering
    const ids = nodes.map((n) => n.id);
    const idx = new Map(ids.map((id, i) => [id, i]));
    const out = new Map(ids.map((id) => [id, []]));
    const inc = new Map(ids.map((id) => [id, []]));
    const real = edges.filter((e) => idx.has(e.from) && idx.has(e.to) && e.from !== e.to);
    real.forEach((e) => {
      out.get(e.from).push(e.to);
      inc.get(e.to).push(e.from);
    });
    const state = new Map();
    const back = new Set();
    const dfs = (u) => {
      state.set(u, 1);
      for (const v of out.get(u)) {
        if (state.get(v) === 1) back.add(u + "→" + v);
        else if (!state.get(v)) dfs(v);
      }
      state.set(u, 2);
    };
    ids.forEach((id) => !state.get(id) && dfs(id));
    const rank = new Map();
    const getRank = (u) => {
      if (rank.has(u)) return rank.get(u);
      rank.set(u, 0);
      const preds = inc.get(u).filter((q) => !back.has(q + "→" + u));
      const r = preds.length ? Math.max(...preds.map((q) => getRank(q) + 1)) : 0;
      rank.set(u, r);
      return r;
    };
    ids.forEach((id) => getRank(id));
    const connected = new Set();
    real.forEach((e) => {
      connected.add(e.from);
      connected.add(e.to);
    });
    const maxRank = Math.max(0, ...[...rank.values()]);
    if (real.length) ids.forEach((id) => !connected.has(id) && rank.set(id, maxRank + 1));
    // virtual nodes so long edges get their own lane instead of crossing boxes
    const chains = new Map(); // edge index -> [from, v1, v2, ..., to]
    const virt = new Set();
    const preds = new Map(ids.map((id) => [id, []]));
    real.forEach((e, i) => {
      const forward = !back.has(e.from + "→" + e.to) && rank.get(e.to) > rank.get(e.from);
      const chain = [e.from];
      if (forward) {
        for (let r = rank.get(e.from) + 1; r < rank.get(e.to); r++) {
          const v = `__v${i}_${r}`;
          virt.add(v);
          rank.set(v, r);
          preds.set(v, [chain[chain.length - 1]]);
          chain.push(v);
        }
        preds.get(e.to).push(chain[chain.length - 1]);
      }
      chain.push(e.to);
      chains.set(i, chain);
    });
    const rows = [];
    [...rank.keys()].forEach((id) => {
      const r = rank.get(id);
      (rows[r] = rows[r] || []).push(id);
    });
    const pos = new Map();
    const finalRows = [];
    rows.filter(Boolean).forEach((row) => {
      const bary = (x) => {
        const ps = (preds.get(x) || []).filter((q) => pos.has(q));
        return ps.length ? ps.reduce((s, q) => s + pos.get(q), 0) / ps.length : 0.5 + (idx.has(x) ? idx.get(x) / 1e4 : 0);
      };
      row.sort((a, b) => bary(a) - bary(b) || (idx.get(a) ?? 1e9) - (idx.get(b) ?? 1e9));
      const nReal = row.filter((x) => !virt.has(x)).length;
      const chunks = nReal > maxPerRow && !row.some((x) => virt.has(x)) ? Math.ceil(nReal / maxPerRow) : 1;
      for (let c = 0; c < chunks; c++) {
        const part = row.slice(Math.round((c * row.length) / chunks), Math.round(((c + 1) * row.length) / chunks));
        part.forEach((id, j) => pos.set(id, (j + 0.5) / part.length));
        finalRows.push(part);
      }
    });
    return { rows: finalRows, back, virt, chains, real };
  }

  function drawGraph(nodes, edges, opts) {
    const W = opts.nodeW || 240;
    const H = opts.nodeH || 84;
    const VW = 26; // virtual node lane width
    const gapX = 26;
    const gapY = opts.gapY || 62;
    const { rows, virt, chains, real } = layout(nodes, edges, opts.maxPerRow || 3);
    const widthOf = (id) => (virt.has(id) ? VW : W);
    const rowW = (row) => row.reduce((s, id) => s + widthOf(id), 0) + gapX * (row.length - 1);
    const width = Math.max(W, ...rows.map(rowW)) + 2 * gapX + 30;
    const xy = new Map();
    rows.forEach((row, r) => {
      let x = (width - rowW(row)) / 2;
      row.forEach((id) => {
        xy.set(id, { x, y: 16 + r * (H + gapY), w: widthOf(id) });
        x += widthOf(id) + gapX;
      });
    });
    const height = 16 + rows.length * (H + gapY) - gapY + 20;
    let svg = `<svg class="graph" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${esc(opts.label || "diagram")}">`;
    svg += `<defs><marker id="arw" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" class="arrowhead"/></marker></defs>`;
    const labels = [];
    const cx = (id) => xy.get(id).x + xy.get(id).w / 2;
    real.forEach((e, i) => {
      const chain = chains.get(i);
      const a = xy.get(e.from);
      const b = xy.get(e.to);
      if (!a || !b) return;
      let d;
      let lab;
      if (b.y > a.y) {
        // through the chain: bottom of source -> each virtual lane -> top of target
        const pts = [[cx(e.from), a.y + H]];
        chain.slice(1, -1).forEach((v) => {
          const p = xy.get(v);
          pts.push([cx(v), p.y], [cx(v), p.y + H]);
        });
        pts.push([cx(e.to), b.y - 2]);
        d = `M${pts[0][0]} ${pts[0][1]}`;
        for (let k = 1; k < pts.length; k++) {
          const [x0, y0] = pts[k - 1];
          const [x1, y1] = pts[k];
          if (x0 === x1) d += ` L${x1} ${y1}`;
          else {
            const my = (y0 + y1) / 2;
            d += ` C${x0} ${my}, ${x1} ${my}, ${x1} ${y1}`;
          }
        }
        // label beside the last segment, just above the target (never on a box)
        const [lx0, ly0] = pts[pts.length - 2];
        const [lx1, ly1] = pts[pts.length - 1];
        lab = { x: (lx0 + lx1) / 2, y: (ly0 + ly1) / 2 };
      } else if (b.y === a.y) {
        const right = b.x > a.x;
        const y = a.y + H / 2;
        const x1 = right ? a.x + a.w : a.x;
        const x2 = right ? b.x - 2 : b.x + b.w + 2;
        d = `M${x1} ${y} L${x2} ${y}`;
        lab = { x: (x1 + x2) / 2, y: y - 10 };
      } else {
        const x1 = a.x + a.w;
        const y1 = a.y + H / 2;
        const x2 = b.x + b.w;
        const y2 = b.y + H / 2;
        const bx = Math.min(width - 6, Math.max(x1, x2) + 24);
        d = `M${x1} ${y1} C${bx} ${y1}, ${bx} ${y2}, ${x2 + 2} ${y2}`;
        lab = { x: bx, y: (y1 + y2) / 2 };
      }
      svg += `<path d="${d}" class="edge${e.dim ? " dim" : ""}" marker-end="url(#arw)"><title>${esc(e.label || "")}</title></path>`;
      if (e.label) labels.push({ ...lab, t: trunc(e.label, 30) });
    });
    const titleChars = Math.floor((W - 24) / 7.4);
    const subChars = Math.floor((W - 24) / 6.1);
    nodes.forEach((n) => {
      const p = xy.get(n.id);
      if (!p) return;
      const cls = ["node", n.selected ? "sel" : "", n.kind ? "k-" + n.kind : "", n.bad ? "bad" : ""].join(" ");
      const tl = wrap(n.title, n.badge ? titleChars - 6 : titleChars, 2);
      const sl = wrap(n.sub, subChars, tl.length > 1 ? 2 : 3);
      svg += `<g class="${cls}" data-nav="${esc(n.nav)}" data-id="${esc(n.id)}" tabindex="0"><title>${esc((n.title || "") + (n.tip ? "\n" + n.tip : ""))}</title>`;
      svg += `<rect x="${p.x}" y="${p.y}" width="${W}" height="${H}" rx="8"/>`;
      if (n.badge) svg += `<text x="${p.x + W - 10}" y="${p.y + 19}" class="badge" text-anchor="end">${esc(n.badge)}</text>`;
      tl.forEach((l, i) => (svg += `<text x="${p.x + 12}" y="${p.y + 20 + i * 16}" class="t">${esc(l)}</text>`));
      const y0 = p.y + 20 + tl.length * 16 + 3;
      sl.forEach((l, i) => (svg += `<text x="${p.x + 12}" y="${y0 + i * 14}" class="s">${esc(l)}</text>`));
      svg += `</g>`;
    });
    // labels: keep them off each other (and off boxes) by nudging up/down in small steps
    const boxes = [];
    nodes.forEach((n) => {
      const q = xy.get(n.id);
      if (q) boxes.push({ x0: q.x, x1: q.x + W, y0: q.y, y1: q.y + H });
    });
    const placed = [];
    const hit = (r) => placed.concat(boxes).some((o) => r.x0 < o.x1 && r.x1 > o.x0 && r.y0 < o.y1 && r.y1 > o.y0);
    labels
      .sort((a, b) => a.y - b.y || a.x - b.x)
      .forEach((l) => {
        const w = l.t.length * 5.6 + 6;
        let x = l.x + 6;
        if (x + w > width - 4) x = Math.max(4, l.x - 6 - w);
        let best = null;
        for (const dy of [0, -13, 13, -26, 26, -39, 39]) {
          const r = { x0: x - 2, x1: x + w, y0: l.y + dy - 9, y1: l.y + dy + 4 };
          if (!hit(r)) {
            best = { r, dy };
            break;
          }
        }
        if (!best) best = { r: { x0: x - 2, x1: x + w, y0: l.y - 9, y1: l.y + 4 }, dy: 0 };
        placed.push(best.r);
        svg += `<text x="${x}" y="${l.y + best.dy + 1}" class="elabel">${esc(l.t)}</text>`;
      });
    return svg + `</svg>`;
  }

  // ----------------------------------------------------------------------------------------------
  // pieces
  // ----------------------------------------------------------------------------------------------
  function ioList(items, title) {
    if (!items || !items.length) return "";
    return `<h4>${title}</h4><ul class="io">${items
      .map(
        (it) =>
          `<li><span class="kind k-${esc(it.kind || "x")}">${esc(it.kind || "")}</span> <strong>${esc(it.name)}</strong>${it.detail ? ` — <span class="muted">${esc(it.detail)}</span>` : ""}${(it.refs || [])
            .map((r) => ` ${refLink(r)}`)
            .join("")}</li>`
      )
      .join("")}</ul>`;
  }

  function refLink(r, label) {
    const t = label || `${r.file}${r.start ? ":" + r.start : ""}`;
    return `<a href="#" class="code-link ${r.status === "bad" ? "bad" : ""}" data-open="${esc(r.file)}" data-start="${r.start || 1}" data-end="${r.end || r.start || 1}" title="Mở trong editor">${esc(t)}</a>`;
  }

  function statusBadge(r) {
    if (r.status === "ok") return `<span class="st ok" title="Đã kiểm tra: khớp với code">✓</span>`;
    if (r.status === "fixed") return `<span class="st fixed" title="Số dòng đã được sửa theo code thật">✓*</span>`;
    if (r.status === "bad") return `<span class="st bad" title="Không khớp với code: file hoặc hàm không tồn tại">✗</span>`;
    return `<span class="st unk" title="Chưa kiểm tra">?</span>`;
  }

  function factsForRef(r) {
    const f = files.get(r.file);
    if (!f) return "";
    const s = r.start || 1;
    const e = r.end || s;
    const parts = [];
    const sym = r.symbol && symOf(r.file, r.symbol);
    if (sym && sym.calls_resolved && sym.calls_resolved.length) {
      parts.push(
        `<div><span class="fl">Gọi tới</span> ${sym.calls_resolved
          .slice(0, 14)
          .map((k) => {
            const [file, q] = k.split("::");
            const t = symOf(file, q);
            return t ? refLink({ file, start: t.start, end: t.end }, file === r.file ? q : `${file.split("/").pop()}::${q}`) : esc(k);
          })
          .join(", ")}</div>`
      );
    }
    const io = (f.io || []).filter((x) => x.line >= s && x.line <= e && !x.dir_only);
    if (io.length) {
      parts.push(
        `<div><span class="fl">Đọc/ghi</span><ul class="mini">${io
          .slice(0, 12)
          .map((x) => `<li><span class="rw ${x.kind}">${x.kind === "write" ? "ghi" : "đọc"}</span> <code>${esc(x.api)}</code>(${esc(trunc(x.target || "", 80))}) ${refLink({ file: r.file, start: x.line }, "L" + x.line)}</li>`)
          .join("")}</ul></div>`
      );
    }
    const ep = f.entry && f.entry.argparse && f.entry.argparse.length && f.entry.argparse.filter((o) => o.line >= s && o.line <= e);
    if (ep && ep.length) {
      parts.push(
        `<div><span class="fl">Tham số dòng lệnh</span><ul class="mini">${ep
          .map((o) => `<li><code>${esc(o.flags.join(", "))}</code>${o.default !== null && o.default !== undefined ? ` = <code>${esc(JSON.stringify(o.default))}</code>` : ""}${o.required ? " <em>bắt buộc</em>" : ""}${o.help ? ` — ${esc(trunc(o.help, 110))}` : ""}</li>`)
          .join("")}</ul></div>`
      );
    }
    const by = (atlas.entrypoints || []).find((x) => x.file === r.file);
    if (by && by.invoked_by && by.invoked_by.length && (sym ? sym.name === "main" : s <= 2)) {
      parts.push(`<div><span class="fl">Được chạy bởi</span> ${by.invoked_by.slice(0, 6).map((x) => refLink({ file: x.file, start: x.line })).join(", ")}</div>`);
    }
    return parts.length ? `<div class="facts">${parts.join("")}</div>` : "";
  }

  function codeRef(r, i) {
    const key = refKey(r);
    const open = openSnips.has(key);
    const snip = snippets.get(key);
    let body = "";
    if (open) {
      if (!snip || snip === "loading") body = `<div class="muted pad">Đang đọc file…</div>`;
      else if (snip.error) body = `<div class="err pad">${esc(snip.error)}</div>`;
      else {
        const langOf = files.get(r.file)?.lang || "python";
        body = `<pre class="code">${snip.lines
          .map((l, j) => `<span class="ln" data-open="${esc(r.file)}" data-start="${snip.start + j}">${snip.start + j}</span>${highlight(l, langOf)}`)
          .join("\n")}</pre>${snip.end < (r.end || snip.end) ? `<div class="muted pad">… đã cắt bớt, mở trong editor để xem tiếp</div>` : ""}`;
      }
    }
    return `<div class="ref">
      <div class="ref-h">
        ${statusBadge(r)}
        <button class="link" data-snip="${esc(key)}" data-file="${esc(r.file)}" data-s="${r.start || 1}" data-e="${r.end || ""}">${open ? "▾" : "▸"} <code>${esc(r.file)}</code>${r.symbol ? ` · <strong>${esc(r.symbol)}</strong>` : ""} <span class="muted">L${r.start || "?"}–${r.end || "?"}</span></button>
        <span class="grow"></span>
        ${refLink(r, "Mở ↗")}
      </div>
      ${r.note ? `<div class="note">${esc(r.note)}</div>` : ""}
      ${factsForRef(r)}
      ${body}
    </div>`;
  }

  function askBox(scope, context, refs, facts) {
    const id = `ask-${scope.replace(/[^a-z0-9]+/gi, "-")}`;
    const a = answers.get(id);
    const res = !a
      ? ""
      : a.pending
        ? `<div class="muted pad">Claude đang đọc code và suy nghĩ… (có thể mất 1–2 phút)</div>`
        : a.error
          ? `<div class="err pad">${esc(a.error)}</div>`
          : `<div class="answer">${md(a.markdown)}</div>`;
    askPayload.set(id, { scope, context, refs, facts });
    return `<details class="ask" ${a ? "open" : ""}><summary>💬 Hỏi Claude cách tối ưu / thiết kế lại ${esc(scope)}</summary>
      <textarea id="${id}-q" rows="2" placeholder="Ví dụ: Phần này có chỗ nào chậm, dễ lỗi, hay rò rỉ dữ liệu không? Nếu viết lại thì nên tách thế nào?">${esc(a && a.q ? a.q : "")}</textarea>
      <div class="row"><button class="btn" data-ask="${id}">Gửi cho Claude</button><span class="muted small">qua ${esc(provider)} · gửi kèm ${refs.length} đoạn code</span></div>
      <div id="${id}-a">${res}</div></details>`;
  }
  const askPayload = new Map();

  // ----------------------------------------------------------------------------------------------
  // views
  // ----------------------------------------------------------------------------------------------
  function header() {
    const s = atlas.stats;
    const ck = nar && nar.check;
    const stale = ck && ck.atlas_generated_at && ck.atlas_generated_at !== atlas.generated_at;
    const ckText = !nar
      ? ""
      : !ck
        ? `<span class="pill warn">diễn giải chưa được kiểm tra</span>`
        : ck.problems && ck.problems.length
          ? `<span class="pill bad" title="${esc(ck.problems.map((p) => `${p.where}: ${p.ref} → ${p.problem}`).join("\n"))}">${ck.problems.length} trích dẫn sai</span>`
          : `<span class="pill ok">${ck.refs_ok + ck.refs_fixed} trích dẫn khớp code</span>`;
    const crumbs = [`<a href="#" data-nav="overview">${esc(nar?.title || atlas.root_name)}</a>`];
    const c = compById(st.comp);
    if (st.tab === "system" && c) crumbs.push(`<a href="#" data-nav="comp:${esc(c.id)}">${esc(c.name)}</a>`);
    const sp = c && stepById(c, st.step);
    if (st.tab === "system" && sp) crumbs.push(`<span>${esc(sp.name)}</span>`);
    return `<header>
      <div class="top">
        <nav class="crumbs">${crumbs.join(" <span class='sep'>›</span> ")}</nav>
        <span class="grow"></span>
        <button class="btn ghost" data-cmd="analyze" title="Chạy lại bộ phân tích tĩnh (không cần Claude)">↻ Phân tích lại</button>
        <button class="btn ghost" data-cmd="check" title="Đối chiếu mọi trích dẫn trong diễn giải với code hiện tại">✓ Kiểm tra</button>
        <button class="btn" data-cmd="generate" title="Claude đọc code và viết diễn giải hệ thống">✦ ${nar ? "Viết lại diễn giải" : "Nhờ Claude viết diễn giải"}</button>
      </div>
      <div class="meta muted small">${plural(s.python_files, "file Python")}, ${plural(s.shell_files, "file shell")}, ${s.lines.toLocaleString()} dòng, ${s.symbols} hàm/class, ${s.entrypoints} điểm vào${atlas.git && atlas.git.head ? ` · git ${esc(atlas.git.branch)}@${esc(atlas.git.head)}` : ""} · phân tích lúc ${esc(atlas.generated_at.replace("T", " ").slice(0, 16))} · Claude: ${esc(provider)} ${ckText} ${stale ? `<span class="pill warn" title="Code đã được phân tích lại sau lần kiểm tra cuối">cần kiểm tra lại</span>` : ""}</div>
      <div class="tabs"><button class="${st.tab === "system" ? "on" : ""}" data-tab="system">Hệ thống</button><button class="${st.tab === "facts" ? "on" : ""}" data-tab="facts">Sự thật từ code</button></div>
    </header>`;
  }

  function overview() {
    if (!nar) return noNarrative();
    const cs = comps();
    const nodes = cs.map((c) => ({
      id: c.id,
      nav: "comp:" + c.id,
      title: c.name,
      sub: c.summary,
      badge: `${(c.steps || []).length} bước`,
      tip: c.summary,
    }));
    const edges = (nar.flows || []).map((f) => ({ from: f.from, to: f.to, label: f.label }));
    const allRefs = cs.flatMap((c) => (c.code || []).slice(0, 2)).slice(0, 12);
    return `<div class="split">
      <section class="canvas"><h3>Các bộ phận và dữ liệu chảy giữa chúng</h3><p class="muted small">Bấm vào một bộ phận để xem các bước bên trong.</p>${drawGraph(nodes, edges, { label: "system overview", maxPerRow: 3 })}</section>
      <aside class="detail">
        <h2>${esc(nar.title || atlas.root_name)}</h2>
        <p>${esc(nar.summary || "")}</p>
        ${(nar.how_to_run || []).length ? `<h4>Cách chạy</h4><ul class="run">${nar.how_to_run.map((r) => `<li><code>${esc(r.command)}</code><div class="muted">${esc(r.what || "")}</div></li>`).join("")}</ul>` : ""}
        <h4>Bộ phận</h4><ol class="comps">${cs.map((c) => `<li><a href="#" data-nav="comp:${esc(c.id)}"><strong>${esc(c.name)}</strong></a> — ${esc(c.summary || "")}</li>`).join("")}</ol>
        ${(nar.glossary || []).length ? `<details><summary><h4 class="inline">Thuật ngữ (${nar.glossary.length})</h4></summary><dl>${nar.glossary.map((g) => `<dt>${esc(g.term)}</dt><dd>${esc(g.meaning)}</dd>`).join("")}</dl></details>` : ""}
        ${(nar.open_questions || []).length ? `<h4>Câu hỏi còn mở</h4><ul>${nar.open_questions.map((q) => `<li>${esc(q)}</li>`).join("")}</ul>` : ""}
        ${askBox("toàn hệ thống", { title: nar.title, summary: nar.summary, components: cs.map((c) => ({ id: c.id, name: c.name, summary: c.summary, inputs: c.inputs, outputs: c.outputs, steps: (c.steps || []).map((s) => s.name) })), flows: nar.flows }, allRefs, "")}
      </aside></div>`;
  }

  function stepGraph(c, selected) {
    const steps = c.steps || [];
    const nodes = steps.map((s, i) => ({
      id: s.id,
      nav: `step:${c.id}:${s.id}`,
      title: `${i + 1}. ${s.name}`,
      sub: s.summary,
      selected: s.id === selected,
      bad: (s.code || []).some((r) => r.status === "bad"),
    }));
    const edges = [];
    steps.forEach((s) => (s.next || []).forEach((n) => edges.push({ from: s.id, to: n })));
    if (!edges.length) for (let i = 0; i + 1 < steps.length; i++) edges.push({ from: steps[i].id, to: steps[i + 1].id, dim: true });
    return drawGraph(nodes, edges, { label: c.name + " steps", maxPerRow: 2, nodeW: 280, nodeH: 74, gapY: 44 });
  }

  function componentView(c) {
    const inFlows = (nar.flows || []).filter((f) => f.to === c.id);
    const outFlows = (nar.flows || []).filter((f) => f.from === c.id);
    const refs = (c.code || []).concat((c.steps || []).flatMap((s) => (s.code || []).slice(0, 1))).slice(0, 10);
    return `<div class="split">
      <section class="canvas"><h3>Các bước trong “${esc(c.name)}”</h3><p class="muted small">Bấm vào một bước để xem nó làm gì và code nằm ở đâu.</p>${stepGraph(c, null)}</section>
      <aside class="detail">
        <h2>${esc(c.name)}</h2>
        <p>${esc(c.summary || "")}</p>
        ${c.why ? `<p class="muted">${esc(c.why)}</p>` : ""}
        ${inFlows.length ? `<h4>Nhận từ</h4><ul>${inFlows.map((f) => `<li><a href="#" data-nav="comp:${esc(f.from)}">${esc(compById(f.from)?.name || f.from)}</a>: ${esc(f.label || "")}</li>`).join("")}</ul>` : ""}
        ${outFlows.length ? `<h4>Chuyển cho</h4><ul>${outFlows.map((f) => `<li><a href="#" data-nav="comp:${esc(f.to)}">${esc(compById(f.to)?.name || f.to)}</a>: ${esc(f.label || "")}</li>`).join("")}</ul>` : ""}
        ${ioList(c.inputs, "Đầu vào")}
        ${ioList(c.outputs, "Đầu ra")}
        ${(c.code || []).length ? `<h4>Code chính</h4>${c.code.map(codeRef).join("")}` : ""}
        <h4>Các bước</h4><ol>${(c.steps || []).map((s) => `<li><a href="#" data-nav="step:${esc(c.id)}:${esc(s.id)}">${esc(s.name)}</a> — <span class="muted">${esc(s.summary || "")}</span></li>`).join("")}</ol>
        ${askBox(`bộ phận “${c.name}”`, c, refs, "")}
      </aside></div>`;
  }

  function stepView(c, s) {
    const steps = c.steps || [];
    const i = steps.findIndex((x) => x.id === s.id);
    const prev = steps[i - 1];
    const next = (s.next || []).map((n) => stepById(c, n)).filter(Boolean);
    const nextLinks = (next.length ? next : steps[i + 1] ? [steps[i + 1]] : []).map((n) => `<a href="#" data-nav="step:${esc(c.id)}:${esc(n.id)}">${esc(n.name)} →</a>`).join(" ");
    return `<div class="split">
      <section class="canvas"><h3>Các bước trong “${esc(c.name)}”</h3>${stepGraph(c, s.id)}</section>
      <aside class="detail">
        <div class="stepnav">${prev ? `<a href="#" data-nav="step:${esc(c.id)}:${esc(prev.id)}">← ${esc(prev.name)}</a>` : ""}<span class="grow"></span>${nextLinks}</div>
        <h2>${i + 1}. ${esc(s.name)}</h2>
        <p>${esc(s.summary || "")}</p>
        ${(s.does || []).length ? `<h4>Làm gì</h4><ol class="does">${s.does.map((d) => `<li>${esc(d)}</li>`).join("")}</ol>` : ""}
        ${ioList(s.inputs, "Đầu vào")}
        ${ioList(s.outputs, "Đầu ra")}
        <h4>Nằm ở đâu trong code</h4>
        ${(s.code || []).length ? s.code.map(codeRef).join("") : `<p class="muted">Diễn giải không trích code cho bước này.</p>`}
        ${(s.notes || []).length ? `<h4>Lưu ý</h4><ul>${s.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}
        ${askBox(`bước “${s.name}”`, { component: c.name, step: s }, s.code || [], "")}
      </aside></div>`;
  }

  function noNarrative() {
    // without Claude: a rough map of top-level folders, linked by imports and by shell scripts that run code
    const top = (p) => (p.includes("/") ? p.split("/")[0] : "(gốc)");
    const groups = new Map();
    atlas.files.forEach((f) => {
      const g = top(f.path);
      const x = groups.get(g) || { files: 0, lines: 0, entry: 0 };
      x.files++;
      x.lines += f.lines || 0;
      if (f.entry && f.entry.is_main) x.entry++;
      groups.set(g, x);
    });
    const edgeSet = new Map();
    const add = (a, b, label) => {
      if (a === b) return;
      const k = a + "→" + b;
      const e = edgeSet.get(k) || { from: a, to: b, n: 0, label };
      e.n++;
      edgeSet.set(k, e);
    };
    (atlas.graph.runs || []).forEach(([a, b]) => add(top(a), top(b), "chạy"));
    (atlas.graph.imports || []).forEach(([a, b]) => add(top(a), top(b), "import"));
    const nodes = [...groups.entries()].map(([g, x]) => ({ id: g, nav: "folder:" + g, title: g + "/", sub: `${x.files} file, ${x.lines.toLocaleString()} dòng, ${x.entry} script chạy được`, kind: "folder" }));
    const edges = [...edgeSet.values()].map((e) => ({ from: e.from, to: e.to, label: `${e.label} ×${e.n}` }));
    return `<div class="split">
      <section class="canvas"><h3>Bản đồ thô theo thư mục (chưa có diễn giải)</h3><p class="muted small">Mũi tên: script shell chạy code, hoặc file import file. Bấm vào thư mục để xem file và hàm.</p>${drawGraph(nodes, edges, { label: "folders", maxPerRow: 3 })}</section>
      <aside class="detail">
        <h2>Chưa có diễn giải hệ thống</h2>
        <p>Bước 1 (phân tích tĩnh) đã xong: tab <a href="#" data-tab="facts">Sự thật từ code</a> có đủ điểm vào, file đọc/ghi, hàm và số dòng.</p>
        <p>Bước 2 cần Claude: đọc kết quả bước 1 cùng code, rồi chia hệ thống thành bộ phận → bước, mỗi bước có đầu vào, đầu ra và đoạn code. Mọi trích dẫn được kiểm tra lại với code thật.</p>
        <div class="row"><button class="btn" data-cmd="generate">✦ Nhờ Claude viết diễn giải</button><button class="btn ghost" data-cmd="import">Nhập JSON từ clipboard</button></div>
        <p class="muted small">Đang dùng: ${esc(provider)}. Đổi trong Settings → Code Atlas → Claude Provider.</p>
      </aside></div>`;
  }

  // ---------------------------------------------------------------------------- facts tab
  function factsView() {
    const q = (st.q || "").toLowerCase();
    const match = (...xs) => !q || xs.some((x) => String(x ?? "").toLowerCase().includes(q));
    const folder = st.folder;
    const inFolder = (p) => !folder || p === folder || p.startsWith(folder + "/") || (folder === "(gốc)" && !p.includes("/"));
    const eps = (atlas.entrypoints || []).filter((e) => inFolder(e.file) && match(e.file, e.doc));
    const io = [];
    atlas.files.forEach((f) =>
      (f.io || []).forEach((x) => {
        if (!st.ioAll && (x.dir_only || x.listing)) return;
        if (inFolder(f.path) && match(f.path, x.api, x.target, x.symbol)) io.push({ f: f.path, ...x });
      })
    );
    const fl = atlas.files.filter((f) => inFolder(f.path) && match(f.path, f.doc, ...(f.symbols || []).map((s) => s.qualname)));
    return `<div class="facts-tab">
      <div class="row filters">
        <input id="q" type="search" placeholder="Lọc theo tên file, hàm, đường dẫn dữ liệu…" value="${esc(st.q || "")}">
        ${folder ? `<span class="pill">thư mục: ${esc(folder)} <a href="#" data-folder="">✕</a></span>` : ""}
        <span class="muted small">Mọi thứ ở tab này do máy trích từ code, không qua Claude.</span>
      </div>
      <h3>Điểm vào: script chạy được (${eps.length})</h3>
      <table class="t"><thead><tr><th>Script</th><th>Làm gì (docstring)</th><th>Tham số</th><th>Được chạy bởi</th></tr></thead><tbody>
      ${eps
        .slice(0, 300)
        .map(
          (e) => `<tr><td>${refLink({ file: e.file, start: 1 }, e.file)}</td><td>${esc(trunc(e.doc || "", 140))}</td><td class="num">${e.options || ""}</td><td>${(e.invoked_by || [])
            .slice(0, 4)
            .map((x) => refLink({ file: x.file, start: x.line }))
            .join("<br>")}${e.invoked_by && e.invoked_by.length > 4 ? `<br><span class="muted">+${e.invoked_by.length - 4}</span>` : ""}</td></tr>`
        )
        .join("")}</tbody></table>
      <h3>Đọc / ghi file (${io.length}) <label class="small muted"><input type="checkbox" id="ioAll" ${st.ioAll ? "checked" : ""}> gồm cả tạo thư mục, liệt kê file</label></h3>
      <table class="t"><thead><tr><th></th><th>Đường dẫn (biểu thức trong code)</th><th>Hàm gọi</th><th>Ở đâu</th></tr></thead><tbody>
      ${io
        .slice(0, 600)
        .map((x) => `<tr><td><span class="rw ${x.kind}">${x.kind === "write" ? "ghi" : "đọc"}</span></td><td><code>${esc(trunc(x.target || "", 110))}</code></td><td><code>${esc(x.api)}</code></td><td>${refLink({ file: x.f, start: x.line }, `${x.f}:${x.line}`)}${x.symbol ? ` <span class="muted">${esc(x.symbol)}</span>` : ""}</td></tr>`)
        .join("")}</tbody></table>
      ${io.length > 600 ? `<p class="muted">… còn ${io.length - 600} dòng, hãy lọc.</p>` : ""}
      <h3>File, hàm và class (${fl.length})</h3>
      ${fl
        .slice(0, 400)
        .map(
          (f) => `<details class="file"><summary><code>${esc(f.path)}</code> <span class="muted small">${f.lines || "?"} dòng${f.entry && f.entry.is_main ? " · chạy được" : ""}</span> ${f.doc ? `— <span class="muted">${esc(trunc(f.doc, 120))}</span>` : ""}</summary>
          <ul class="syms">${(f.symbols || [])
            .map((s) => `<li class="d${(s.qualname.match(/\./g) || []).length}">${refLink({ file: f.path, start: s.start, end: s.end }, s.qualname)} <span class="muted small">${s.kind} L${s.start}–${s.end}</span>${s.doc ? ` — ${esc(trunc(s.doc, 120))}` : ""}</li>`)
            .join("")}${(f.runs || [])
            .map((r) => `<li>${refLink({ file: f.path, start: r.line }, "L" + r.line)} chạy <code>${esc(trunc(r.command, 140))}</code></li>`)
            .join("")}</ul></details>`
        )
        .join("")}
    </div>`;
  }

  // ----------------------------------------------------------------------------------------------
  // render + events
  // ----------------------------------------------------------------------------------------------
  function render() {
    if (!atlas) {
      app.innerHTML = `<div class="pad"><h2>Chưa có dữ liệu phân tích</h2><p>Bấm để chạy bộ phân tích tĩnh trên thư mục đang mở.</p><button class="btn" data-cmd="analyze">Phân tích code</button></div>`;
      return;
    }
    const scroll = document.querySelector(".detail")?.scrollTop;
    askPayload.clear();
    let body;
    if (st.tab === "facts") body = factsView();
    else {
      const c = compById(st.comp);
      const s = c && stepById(c, st.step);
      body = s ? stepView(c, s) : c ? componentView(c) : overview();
    }
    app.innerHTML = header() + `<main>${body}</main>`;
    const d = document.querySelector(".detail");
    if (d && scroll && keepScroll) d.scrollTop = scroll;
    keepScroll = false;
  }
  let keepScroll = false;

  function nav(target) {
    const [kind, a, b] = target.split(":");
    if (kind === "overview") Object.assign(st, { tab: "system", comp: null, step: null });
    if (kind === "comp") Object.assign(st, { tab: "system", comp: a, step: null });
    if (kind === "step") Object.assign(st, { tab: "system", comp: a, step: b });
    if (kind === "folder") Object.assign(st, { tab: "facts", folder: a });
    save();
    render();
    window.scrollTo(0, 0);
  }

  app.addEventListener("click", (ev) => {
    const t = ev.target.closest("[data-nav],[data-open],[data-cmd],[data-tab],[data-snip],[data-ask],[data-folder]");
    if (!t) return;
    ev.preventDefault();
    if (t.dataset.open !== undefined && t.dataset.open !== "") {
      vscode.postMessage({ type: "openFile", file: t.dataset.open, start: +t.dataset.start || 1, end: +t.dataset.end || +t.dataset.start || 1 });
    } else if (t.dataset.nav) nav(t.dataset.nav);
    else if (t.dataset.cmd) vscode.postMessage({ type: t.dataset.cmd });
    else if (t.dataset.tab) {
      st.tab = t.dataset.tab;
      save();
      render();
    } else if (t.dataset.folder !== undefined) {
      st.folder = t.dataset.folder || null;
      save();
      render();
    } else if (t.dataset.snip) {
      const key = t.dataset.snip;
      if (openSnips.has(key)) openSnips.delete(key);
      else {
        openSnips.add(key);
        if (!snippets.has(key)) {
          snippets.set(key, "loading");
          vscode.postMessage({ type: "getSnippet", id: key, ref: { file: t.dataset.file, start: +t.dataset.s || 1, end: t.dataset.e ? +t.dataset.e : undefined } });
        }
      }
      keepScroll = true;
      render();
    } else if (t.dataset.ask) {
      const id = t.dataset.ask;
      const pl = askPayload.get(id);
      const q = document.getElementById(id + "-q")?.value || "";
      answers.set(id, { pending: true, q });
      keepScroll = true;
      render();
      vscode.postMessage({ type: "ask", id, scope: pl.scope, question: q, context: pl.context, refs: (pl.refs || []).filter((r) => r.status !== "bad"), facts: pl.facts });
    }
  });

  app.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && ev.target.closest && ev.target.closest("g[data-nav]")) nav(ev.target.closest("g[data-nav]").dataset.nav);
  });

  app.addEventListener("input", (ev) => {
    if (ev.target.id === "q") {
      st.q = ev.target.value;
      save();
      clearTimeout(qTimer);
      qTimer = setTimeout(() => {
        const pos = ev.target.selectionStart;
        render();
        const el = document.getElementById("q");
        el.focus();
        el.setSelectionRange(pos, pos);
      }, 250);
    }
  });
  let qTimer;
  app.addEventListener("change", (ev) => {
    if (ev.target.id === "ioAll") {
      st.ioAll = ev.target.checked;
      save();
      render();
    }
  });

  window.addEventListener("message", (ev) => {
    const m = ev.data;
    if (m.type === "data") {
      atlas = m.atlas;
      nar = m.narrative;
      root = m.root;
      provider = m.provider;
      files = new Map((atlas?.files || []).map((f) => [f.path, f]));
      if (st.comp && !compById(st.comp)) Object.assign(st, { comp: null, step: null });
      snippets.clear();
      render();
    } else if (m.type === "snippet") {
      snippets.set(m.id, m);
      keepScroll = true;
      render();
    } else if (m.type === "answer") {
      const q = (answers.get(m.id) || {}).q;
      answers.set(m.id, m.pending ? { pending: true, q } : m.error ? { error: m.error, q } : { markdown: m.markdown, q });
      keepScroll = true;
      render();
    }
  });

  // test hook: the standalone harness feeds data without VS Code
  window.__codeAtlas = { render, nav, setState: (x) => Object.assign(st, x) };
  vscode.postMessage({ type: "ready" });
})();
