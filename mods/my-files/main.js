// A lazy file browser for the focused pane's folder, with bounded read-only previews.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, TextView } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, writeTextFile, appHome, watchFolder, theme, settings, window } from "herdr";

// The panels share data in one VM, but their host tasks belong to separate copies.
const scans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async cx => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue; // The scanning copy closed or reloaded.
    return scan;
  }
  return null;
}

function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
const key = () => JSON.stringify(location());
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
const MARKDOWN = new Set(["md", "markdown", "mdx"]);
const IMAGES = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico", "tiff"]);
const MERMAID = /^```mermaid[^\n]*\n([\s\S]*?)^```[ \t]*$/gm;
const MERMAID_DIR = "data/my-files-mermaid";
const hash = str => { let h = 5381; for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0; return h.toString(36); };
// Splits markdown into text and mermaid segments, so diagrams can be drawn as images between the text.
function segments(text) {
  const out = []; let last = 0;
  for (const m of text.matchAll(MERMAID)) {
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    out.push({ mermaid: m[1] });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}
const PER_FOLDER = 500, TOTAL = 5000;

async function directory(path, on) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows") return windowsDirectory();
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

export default class Files extends View {
  init(_props, cx) {
    this.saved = new Map(); this.mermaid = new Map();
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    this.refresh(cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async cx => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  current(context) {
    return this.context === context && key() === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? `${root}/${path}` : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    const { cwd, on } = location(), next = key();
    const visiting = next !== this.context?.key;
    if (visiting) {
      if (this.context) {
        this.saved.set(this.context.key, { folders: this.folders, file: this.file });
        this.context.watch?.pending?.cancel();
      }
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on, dirtyAt: 0 }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.pending = new Set(); this.marks = {}; this.show(null); this.error = null; this.limited = false;
      this.loading = false;
      if (saved?.file) this.show(saved.file, cx);
    }
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading) return;
    if (context.catchUp && !context.dirtyAt) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: visiting || context.catchUp,
      allowInactive: visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        this.watch(cwd, context, cx);
        const dirtyAtListing = context.dirtyAt;
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          await this.loadFolder(path, context);
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        if (!this.current(context)) return;
        const marks = {};
        let covered = dirtyAtListing;
        if (top?.code === 0) {
          const root = top.stdout.trim();
          const scan = await repoStatus(root, on, request, cx, () => this.context === context);
          if (!scan || !this.current(context)) return;
          const { status, started, pollAt, watchAt } = scan;
          context.lastStatus = started;
          context.pollAt = pollAt;
          context.watchAt = watchAt;
          covered = Math.min(dirtyAtListing, started);
          if (request.urgent && request.after > started) context.catchUp = true;
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[`${root}/${entry.slice(3)}`] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        } else {
          context.watchAt = Date.now();
        }
        if (!this.current(context)) return;
        if (context.dirtyAt <= covered) context.dirtyAt = 0;
        this.marks = marks; this.error = null;
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  show(path, cx) {
    this.code?.release(); this.code = null; this.file = path; this.fileError = null; this.markdown = null; this.preview = true; this.img = null;
    if (!path || !cx) return;
    const context = this.context, root = this.root, on = this.on;
    const ext0 = path.includes(".") ? path.split(".").pop().toLowerCase() : "";
    if (IMAGES.has(ext0)) { this.showImage(path, ext0, cx); return; }
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(`${root}/${path}`, { on });
        if (this.file !== path || !this.current(context)) return;
        if (text === null) { this.fileError = "This file is no longer available"; return; }
        if (text.includes("\0")) { this.fileError = "Binary file · no text preview"; return; }
        const t = theme(), ext = path.includes(".") ? path.split(".").pop() : "txt";
        if (MARKDOWN.has(ext.toLowerCase())) {
          this.markdown = segments(text.length > 400000 ? text.slice(0, 400000) : text);
          for (const seg of this.markdown) if (seg.mermaid !== undefined) this.renderMermaid(seg.mermaid, path, cx);
        }
        this.code = EditorState.new({ language: LANG[ext] ?? ext, readonly: true,
          value: text.length > 400000 ? text.slice(0, 400000) + "\n… (file truncated)" : text,
          syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
      } catch { if (this.file === path && this.current(context)) this.fileError = "Cannot preview this file (binary, too large, or unreadable)"; }
      finally { cx.notify(); }
    });
  }

  // Copies a local image into the app folder (image() only reads from there) and shows it at its own size.
  showImage(path, ext, cx) {
    if (this.on) { this.fileError = "Image preview works for local folders only"; return; }
    const context = this.context, src = `${this.root}/${path}`;
    this.img = { status: "loading" };
    cx.spawn(async cx => {
      try {
        const st = await exec("stat", ["-f", "%m-%z", src]);
        const rel = `${MERMAID_DIR.replace("mermaid", "images")}/${hash(src + st.stdout.trim())}.${ext}`, dir = `${appHome()}/${rel.slice(0, rel.lastIndexOf("/"))}`;
        await exec("mkdir", ["-p", dir]);
        const c = await exec("cp", [src, `${appHome()}/${rel}`]);
        if (c.code !== 0) throw new Error(c.stderr.trim() || "copy failed");
        const dims = await exec("sips", ["-g", "pixelWidth", "-g", "pixelHeight", src]);
        const w = Number(/pixelWidth: (\d+)/.exec(dims.stdout)?.[1]) || 400, h = Number(/pixelHeight: (\d+)/.exec(dims.stdout)?.[1]) || 300;
        if (this.file === path && this.current(context)) this.img = { status: "ready", rel, w, h, zoom: null, x: 0, y: 0 };
      } catch (e) { if (this.file === path) this.img = { status: "error", error: String(e.message ?? e) }; }
      finally { cx.notify(); }
    });
  }

  // Image viewer geometry: the scale (null zoom = fit, never above 100%) and the top-left offset, centred when smaller than the panel.
  geom() {
    const m = this.img, z = settings().zoom || 1, vw = (this.vp?.width ?? 400) / z, vh = (this.vp?.height ?? 400) / z;
    const fit = Math.min(1, vw / m.w, vh / m.h), sc = m.zoom ?? fit, sw = m.w * sc, sh = m.h * sc;
    const place = (v, size, view) => size <= view ? (view - size) / 2 : Math.min(0, Math.max(view - size, v));
    return { vw, vh, fit, sc, sw, sh, x: place(m.x, sw, vw), y: place(m.y, sh, vh) };
  }

  zoomAt(factor, px, py) {
    const m = this.img, g = this.geom(), ns = Math.min(32, Math.max(0.05, g.sc * factor));
    m.zoom = ns; m.x = px - (px - g.x) / g.sc * ns; m.y = py - (py - g.y) / g.sc * ns;
  }

  panBy(dx, dy) {
    const m = this.img, g = this.geom();
    m.zoom = g.sc; m.x = g.x + dx; m.y = g.y + dy;
    const c = this.geom(); m.x = c.x; m.y = c.y;
  }

  imageBody(t) {
    const m = this.img, g = this.geom(), z = settings().zoom || 1, mid = [g.vw / 2, g.vh / 2];
    const btn = (id, label, fn) => div().id(`files-img-${id}`).px(8).py(2).rounded(5).text_size(12).cursor_pointer().text_color(t.muted)
      .hover(s => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => { fn(); cx.notify(); }).child(label);
    return div().id("files-img").flex_1().min_h(0).relative().overflow_hidden()
      .on_size_change((size, cx) => { this.vp = size; cx.notify(); })
      .on_mouse_down("left", e => { this.drag = { x: e.position.x, y: e.position.y }; })
      .on_window_mouse_move((e, cx) => {
        if (!this.drag) return;
        if (e.pressed_button !== "left") { this.drag = null; return; }
        this.panBy((e.position.x - this.drag.x) / z, (e.position.y - this.drag.y) / z);
        this.drag = { x: e.position.x, y: e.position.y }; cx.notify();
      })
      .on_window_mouse_up("left", () => { this.drag = null; })
      .on_pinch((e, cx) => { const p = e.local_position; this.zoomAt(1 + e.delta, p ? p.x / z : mid[0], p ? p.y / z : mid[1]); cx.notify(); })
      .on_scroll_wheel((e, cx) => {
        const p = e.local_position;
        if (e.modifiers.control || e.modifiers.platform) this.zoomAt(Math.exp(-e.delta.y / 200), p ? p.x / z : mid[0], p ? p.y / z : mid[1]);
        else this.panBy(e.delta.x / z, e.delta.y / z);
        cx.notify();
      })
      .child(image(m.rel).absolute().left(g.x).top(g.y).w(g.sw).h(g.sh))
      .child(h_flex().absolute().bottom(10).right(10).gap(2).p(2).rounded(7).bg(t.surface).border_1().border_color(t.border).items_center()
        .child(btn("out", "−", () => this.zoomAt(1 / 1.25, mid[0], mid[1])))
        .child(div().w(46).text_center().text_size(12).text_color(t.muted).child(`${Math.round(g.sc * 100)}%`))
        .child(btn("in", "+", () => this.zoomAt(1.25, mid[0], mid[1])))
        .child(btn("fit", "Fit", () => { m.zoom = null; m.x = 0; m.y = 0; }))
        .child(btn("one", "100%", () => this.zoomAt(1 / g.sc, mid[0], mid[1]))));
  }

  // Draws one diagram to a cached PNG with mermaid-cli (mmdc); the host shows it with image().
  renderMermaid(source, path, cx) {
    const dark = settings().dark !== false, key = hash(source + (dark ? "d" : "l"));
    const entry = this.mermaid.get(key);
    if (entry) return;
    const state = { status: "loading" };
    this.mermaid.set(key, state);
    cx.spawn(async cx => {
      try {
        const rel = `${MERMAID_DIR}/${key}.png`, dir = `${appHome()}/${MERMAID_DIR}`, base = `${dir}/${key}`;
        await exec("mkdir", ["-p", dir]);
        await writeTextFile(`${base}.mmd`, source);
        const r = await exec("mmdc", ["-i", `${base}.mmd`, "-o", `${base}.png`, "-b", "transparent", "-s", "2", "-w", "900",
          "-t", dark ? "dark" : "default", "-p", `${appHome()}/mods/my-files/puppeteer.json`], { timeout: 60000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout || "mmdc failed").trim().split("\n").slice(0, 3).join(" "));
        const dims = await exec("sips", ["-g", "pixelWidth", "-g", "pixelHeight", `${base}.png`]);
        const w = Number(/pixelWidth: (\d+)/.exec(dims.stdout)?.[1]), h = Number(/pixelHeight: (\d+)/.exec(dims.stdout)?.[1]);
        Object.assign(state, { status: "ready", rel, w: w / 2, h: h / 2 });
      } catch (e) { Object.assign(state, { status: "error", error: String(e.message ?? e) }); }
      finally { cx.notify(); }
    });
  }

  previewBody(t) {
    const dark = settings().dark !== false;
    return v_flex().id("files-md").flex_1().min_h(0).overflow_y_scrollbar().p(14).gap(10).children(
      this.markdown.map((seg, i) => {
        if (seg.text !== undefined) return TextView.markdown(`files-md-${this.file}-${i}`, seg.text).selectable(true);
        const m = this.mermaid.get(hash(seg.mermaid + (dark ? "d" : "l")));
        if (m?.status === "ready") return div().id(`files-mm-${i}`).overflow_x_scrollbar().child(image(m.rel).w(m.w).h(m.h).flex_none());
        return div().p(8).rounded(6).bg(t.surface).text_size(12).text_color(m?.status === "error" ? t.ansi1 : t.dim)
          .child(m?.status === "error" ? `Mermaid: ${m.error}` : "Rendering diagram…");
      }));
  }

  rows(prefix, depth, out, t) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path), mark = this.marks[`${this.root}/${path}`];
      out.push(h_flex().id(`file-${path}`).h(28).flex_none().pl(8 + depth * 18).pr(8).gap(7).items_center().rounded(7).cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => entry.dir ? this.toggle(path, cx) : this.show(path, cx))
        .child(entry.dir ? svg(`mods/my-files/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
        .child(svg(`mods/my-files/${entry.dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().child(entry.name))
        .when(Boolean(mark), el => el.child(div().text_size(11).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child(mark))));
      if (entry.dir && open) this.rows(path, depth + 1, out, t);
    }
    return out;
  }

  render(cx) {
    if (key() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const t = theme();
    const font = this.code ? settings() : null;
    return v_flex().id("files").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .when(Boolean(this.file), el => el.child(div().id("files-back").w(20).cursor_pointer().text_color(t.muted).on_click((_e, cx) => { this.show(null); cx.notify(); }).child("←")))
        .child(div().font_semibold().child("Files"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(12).text_color(t.dim).child(this.file ?? this.root?.split(/[\\/]/).pop() ?? ""))
        .when(Boolean(this.file && this.markdown && this.code), el => el.child(h_flex().flex_none().gap(2).p(2).rounded(7).bg(t.surface)
          .children([[true, "Preview"], [false, "Source"]].map(([mode, label]) => div().id(`files-mode-${label}`).px(8).py(2).rounded(5).text_size(12).cursor_pointer()
            .when(this.preview === mode, el => el.bg(t.selected).text_color(t.foreground)).when(this.preview !== mode, el => el.text_color(t.muted))
            .on_click((_e, cx) => { this.preview = mode; cx.notify(); }).child(label))))))
      .when(!this.file, el => el.child(v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().p(6).children(this.rows("", 0, [], t))
        .when(Boolean(this.error) || !this.entries.get("")?.length, el => el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
        .when(this.limited, el => el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")))))
      .when(Boolean(this.file && this.img), el => el.child(this.img.status === "ready"
        ? this.imageBody(t)
        : div().p(12).text_color(this.img.status === "error" ? t.ansi1 : t.dim).child(this.img.error || "Loading image…")))
      .when(Boolean(this.file && !this.img), el => el.child(this.code && this.markdown && this.preview ? this.previewBody(t) : this.code
        ? Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0)
        : div().p(12).text_color(t.dim).child(this.fileError || "Loading file…")));
  }
}
