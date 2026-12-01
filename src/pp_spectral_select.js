// ═══════════════════════════════════════════════════════════════════════
// PREPROCESSING ▸ SPECTRAL SELECTION + GAIN FADER
//
// Selection tools for the Preprocessing viewer's spectrogram, next to the
// existing time selection (main.js's ppSel):
//   Time       drag across the waveform/spectrogram (main.js, unchanged)
//   Rectangle  drag a box in time × frequency
//   Lasso      drag a free-hand outline; it closes on release
//   Brush      paint; the brush is a circle of the chosen size on screen
//   Curve      click points; they join into a smooth closed curve (like
//              PowerPoint's Curve). Close it by clicking the first point,
//              double-clicking or pressing Enter; Backspace removes the last
//              point, Esc cancels.
// Shift adds a new shape to the selection instead of replacing it. A plain
// click (no drag) places the playhead and clears the selection, as with the
// time tool. A spectral selection and a time selection never coexist: making
// one clears the other.
//
// Shapes are kept in viewer coordinates (seconds on the displayed timeline,
// Hz on the displayed frequency axis):
//   { kind: "poly",  pts: [{t, f}] }            rectangle, lasso, curve
//   { kind: "brush", pts: [{t, f}], rt, rf }     stroke; rt/rf = brush radius
//                                                 in s / Hz at paint time
//
// Gain fader: one dB value applied as an edit in the chain to whatever is
// selected — the spectral selection, else the time selection, else the
// whole recording. The edit is
//   { type: "gain", db, scope: "all" | "time" | "spec", t0, t1, shapes, n }
// with times/frequencies converted to the edit chain's own timeline (noise
// padding taken off, frequency drop undone), so it replays in order with
// Vanish/Delete. Spectral gain runs as a short-time Fourier transform
// whose bins are scaled by a soft mask rasterised from the shapes.
// ═══════════════════════════════════════════════════════════════════════

// Two later additions:
//   Lasso "Anchor to 0 kHz": the stroke is only the TOP edge of the shape,
//   which always reaches down to 0 kHz. Moving back in time erases the
//   stroke back to the pointer, so the edge stays a function of time.
//   Hand tool: click a shape to choose it (Shift/Ctrl-click toggles more),
//   click empty space to choose none; drag chosen shapes to move them;
//   Delete removes only the chosen ones. While any are chosen, the Gain
//   fader acts on those alone. A chosen shape carries `chosen: true`.

// Mask shapes ({ kind: "mask", pts: [{t, f}], dt, df, w, h, bits }) are
// made by Voice notes (voice_notes.js, vnContours): a w × h grid of cells,
// each dt seconds × df Hz, starting at pts[0], packed 0/1 in base64 `bits`
// (rows from low to high frequency). They draw, hit-test, move and process
// like the other shapes.

let ssTool = "time"; // "time" | "rect" | "lasso" | "brush" | "curve" | "hand"
let ssShapes = [];
let ssDraft = null; // gesture in progress
let ssHover = null; // {x, y} on the spectrogram, for the brush ring / curve preview
let ssBrushPx = 14; // brush radius in screen pixels

// ── Coordinates ──────────────────────────────────────────────────────────
function ssGeom() {
  return { W: getVizWidth(), H: $("sWrap").clientHeight };
}
function ssX(t, g) {
  return ((t - viewStart) / viewDur) * g.W;
}
function ssY(f, g) {
  return g.H * (1 - (f - fvMin) / (fvMax - fvMin));
}
function ssT(x, g) {
  return viewStart + (x / g.W) * viewDur;
}
function ssF(y, g) {
  return fvMin + (1 - y / g.H) * (fvMax - fvMin);
}
function ssPt(e, g) {
  return { t: ssT(e.offsetX, g), f: ssF(e.offsetY, g) };
}

// Closed Catmull–Rom curve through the clicked points, as a polygon.
function ssSmoothClosed(pts, perSeg = 14) {
  const n = pts.length;
  if (n < 3) return pts.slice();
  const out = [];
  for (let i = 0; i < n; i++) {
    const p0 = pts[(i - 1 + n) % n],
      p1 = pts[i],
      p2 = pts[(i + 1) % n],
      p3 = pts[(i + 2) % n];
    for (let s = 0; s < perSeg; s++) {
      const u = s / perSeg,
        u2 = u * u,
        u3 = u2 * u;
      const c = (a, b, cc, d) =>
        0.5 * (2 * b + (-a + cc) * u + (2 * a - 5 * b + 4 * cc - d) * u2 + (-a + 3 * b - 3 * cc + d) * u3);
      out.push({ t: c(p0.t, p1.t, p2.t, p3.t), f: c(p0.f, p1.f, p2.f, p3.f) });
    }
  }
  return out;
}

function ssExtent(shapes) {
  let t0 = Infinity,
    t1 = -Infinity,
    f0 = Infinity,
    f1 = -Infinity;
  shapes.forEach((s) => {
    if (s.kind === "mask") {
      const a = s.pts[0];
      t0 = Math.min(t0, a.t);
      t1 = Math.max(t1, a.t + s.w * s.dt);
      f0 = Math.min(f0, a.f);
      f1 = Math.max(f1, a.f + s.h * s.df);
      return;
    }
    const rt = s.kind === "brush" ? s.rt : 0,
      rf = s.kind === "brush" ? s.rf : 0;
    s.pts.forEach((p) => {
      t0 = Math.min(t0, p.t - rt);
      t1 = Math.max(t1, p.t + rt);
      f0 = Math.min(f0, p.f - rf);
      f1 = Math.max(f1, p.f + rf);
    });
  });
  return { t0, t1, f0: Math.max(0, f0), f1 };
}

// ── Tool switching ───────────────────────────────────────────────────────
function ssSetTool(tool) {
  ssTool = tool;
  ssDraft = null;
  document.querySelectorAll("[data-ss-tool]").forEach((b) => b.classList.toggle("atool", b.dataset.ssTool === tool));
  const br = $("ssBrushRow");
  if (br) br.style.display = tool === "brush" ? "" : "none";
  const lr = $("ssLassoRow");
  if (lr) lr.style.display = tool === "lasso" ? "" : "none";
  const hint = $("ssToolHint");
  if (hint)
    hint.textContent = {
      time: "Drag across the waveform or spectrogram to select a stretch of time.",
      rect: "Drag a box on the spectrogram. Shift adds to the selection.",
      lasso: "Drag an outline on the spectrogram; it closes when you let go. Shift adds.",
      brush: "Paint on the spectrogram. Shift adds to the selection.",
      curve: "Click points on the spectrogram; click the first point, double-click or press Enter to close. Backspace removes a point, Esc cancels.",
      hand: "Click a shape to choose it; Shift/Ctrl-click to choose more or deselect one; click empty space to choose none. Drag chosen shapes to move them; Delete removes them. Gain acts on the chosen shapes.",
    }[tool];
  // in the row under the waveform the hint is hidden: it shows as the tool row's tooltip
  const toolRow = hint && hint.parentElement.querySelector("[data-ss-tool]");
  if (toolRow) toolRow.parentElement.title = hint.textContent;
  const sc = $("specI");
  if (sc && typeof viewerMode !== "undefined" && viewerMode === "preprocess")
    sc.style.cursor = ssCursorFor(tool);
  if (typeof render === "function" && rawSamples) render();
}
function ssCursorFor(tool, overShape) {
  if (tool === "time") return "text";
  if (tool === "brush") return "none";
  if (tool === "hand") return overShape ? "grab" : "default";
  return "crosshair";
}
function ssLassoAnchored() {
  const el = $("ssLassoAnchor");
  return !!(el && el.checked);
}
function ssOnBrushSize() {
  const v = parseFloat($("ssBrushSize").value);
  if (isFinite(v)) ssBrushPx = Math.max(2, Math.min(80, v));
}

function ssActive(src) {
  return (
    src === "spec" &&
    ssTool !== "time" &&
    typeof viewerMode !== "undefined" &&
    viewerMode === "preprocess" &&
    !trimMode &&
    !!rawSamples
  );
}

// ── Selection state ──────────────────────────────────────────────────────
function ssHasSel() {
  return ssShapes.length > 0;
}
function ssClearShapes(silent) {
  if (!ssShapes.length && !ssDraft) return;
  ssShapes = [];
  ssDraft = null;
  if (!silent) {
    ssUpdateUi();
    if (rawSamples) render();
  }
}
function ssCommit(shape, add) {
  if (!add) ssShapes = [];
  ssShapes.push(shape);
  // A spectral selection replaces the time selection.
  if (ppSel) {
    ppSel = null;
    updatePpSelReadout(); // calls ssUpdateUi
  } else ssUpdateUi();
  render();
}

function ssChosen() {
  return ssShapes.filter((s) => s.chosen);
}
// What the Gain fader and the readout act on: the chosen shapes if any,
// else all of them.
function ssTargetShapes() {
  const c = ssChosen();
  return c.length ? c : ssShapes;
}
function ssDeleteChosen() {
  const n = ssChosen().length;
  if (!n) return false;
  ssShapes = ssShapes.filter((s) => !s.chosen);
  ssUpdateUi();
  if (!ssShapes.length) updatePpSelReadout();
  render();
  log(`Removed ${n} shape${n > 1 ? "s" : ""} from the spectral selection.`, "ok");
  return true;
}

// Readout + button states. Called from main.js's updatePpSelReadout too.
function ssUpdateUi() {
  const has = ssHasSel();
  const nChosen = ssChosen().length;
  if (has) {
    const el = $("ppSelReadout");
    const x = ssExtent(ssTargetShapes());
    if (el)
      el.textContent =
        `Spectral: ${ssShapes.length} shape${ssShapes.length > 1 ? "s" : ""}` +
        (nChosen ? ` (${nChosen} chosen)` : "") +
        `, ${Math.max(0, x.t0).toFixed(3)}–${Math.min(duration, x.t1).toFixed(3)} s, ` +
        `${(x.f0 / 1000).toFixed(1)}–${(x.f1 / 1000).toFixed(1)} kHz`;
    const cb = $("btnClearPpSel");
    if (cb) cb.disabled = false;
  }
  const pv = $("btnPpVanish");
  if (pv && has) pv.disabled = false;
  const dc = $("btnSsDeleteChosen");
  if (dc) {
    dc.style.display = has ? "" : "none";
    dc.disabled = !nChosen;
  }
  const scope = $("gainScope");
  if (scope) {
    const hasTime = !!(ppSel && ppSel.t1 > ppSel.t0);
    scope.textContent = has
      ? nChosen
        ? `Applies to: the ${nChosen} chosen shape${nChosen > 1 ? "s" : ""}`
        : "Applies to: the spectral selection"
      : hasTime
        ? `Applies to: the time selection (${ppSel.t0.toFixed(3)}–${ppSel.t1.toFixed(3)} s)`
        : "Applies to: the whole recording";
  }
  const ab = $("btnGainApply");
  if (ab) ab.disabled = !rawSamples;
}

// ── Hit testing (screen pixels) ──────────────────────────────────────────
function ssHitShape(s, x, y, g) {
  if (s.kind === "mask") {
    const a = s.pts[0];
    const c = Math.floor((ssT(x, g) - a.t) / s.dt),
      r = Math.floor((ssF(y, g) - a.f) / s.df);
    if (c < 0 || r < 0 || c >= s.w || r >= s.h) return false;
    // Forgiving by a cell either way: the contour can be thin on screen.
    const raw = atob(s.bits);
    for (let dr = -1; dr <= 1; dr++)
      for (let dc = -1; dc <= 1; dc++) {
        const rr = r + dr,
          cc = c + dc;
        if (rr < 0 || cc < 0 || rr >= s.h || cc >= s.w) continue;
        const i = rr * s.w + cc;
        if ((raw.charCodeAt(i >> 3) >> (i & 7)) & 1) return true;
      }
    return false;
  }
  if (s.kind === "poly") {
    let inside = false;
    const pts = s.pts;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const xi = ssX(pts[i].t, g),
        yi = ssY(pts[i].f, g),
        xj = ssX(pts[j].t, g),
        yj = ssY(pts[j].f, g);
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-12) + xi) inside = !inside;
    }
    return inside;
  }
  // Brush: within the (possibly elliptical) radius of any stroke segment.
  const rx = (s.rt * g.W) / viewDur,
    ry = (s.rf * g.H) / (fvMax - fvMin);
  if (!(rx > 0) || !(ry > 0)) return false;
  const P = s.pts.map((p) => [ssX(p.t, g) / rx, ssY(p.f, g) / ry]);
  const qx = x / rx,
    qy = y / ry;
  for (let i = 0; i < P.length; i++) {
    const [ax, ay] = P[i],
      [bx, by] = P[Math.min(i + 1, P.length - 1)];
    const dx = bx - ax,
      dy = by - ay,
      L2 = dx * dx + dy * dy;
    const u = L2 ? Math.max(0, Math.min(1, ((qx - ax) * dx + (qy - ay) * dy) / L2)) : 0;
    if (Math.hypot(qx - (ax + u * dx), qy - (ay + u * dy)) <= 1) return true;
  }
  return false;
}
// Topmost (last drawn) shape under the pointer, or null.
function ssShapeAt(x, y, g) {
  for (let i = ssShapes.length - 1; i >= 0; i--) if (ssHitShape(ssShapes[i], x, y, g)) return ssShapes[i];
  return null;
}

// Anchored lasso: keep the stroke a function of time in the drawing
// direction. Going back erases it to the pointer; going back past the start
// restarts it there.
function ssAnchorPush(d, p) {
  const pts = d.pts;
  if (!d.dir) {
    if (p.t === pts[0].t) {
      pts[0] = p;
      return;
    }
    d.dir = Math.sign(p.t - pts[0].t);
  }
  if ((p.t - pts[0].t) * d.dir <= 0) {
    pts.length = 1;
    pts[0] = { t: pts[0].t, f: p.f };
    d.dir = 0;
    return;
  }
  while (pts.length > 1 && (pts[pts.length - 1].t - p.t) * d.dir >= 0) pts.pop();
  pts.push(p);
}
// The anchored lasso's polygon: the stroke on top, closed along 0 kHz.
function ssAnchoredPoly(pts) {
  return [{ t: pts[0].t, f: 0 }, ...pts.map((p) => ({ t: p.t, f: Math.max(0, p.f) })), { t: pts[pts.length - 1].t, f: 0 }];
}

// ── Pointer handling (called from main.js's makePointer) ─────────────────
// Each returns true when it handled the event.
function ssMouseDown(e, src) {
  if (!ssActive(src) || e.button !== 0) return false;
  const g = ssGeom();
  const p = ssPt(e, g);
  if (ssTool === "hand") {
    const hit = ssShapeAt(e.offsetX, e.offsetY, g);
    const multi = e.shiftKey || e.ctrlKey || e.metaKey;
    if (!hit) {
      if (!multi) ssShapes.forEach((s) => delete s.chosen);
    } else if (multi) {
      if (hit.chosen) delete hit.chosen;
      else hit.chosen = true;
    } else if (!hit.chosen) {
      ssShapes.forEach((s) => delete s.chosen);
      hit.chosen = true;
    }
    // Pressing on a chosen shape can drag every chosen shape.
    if (hit && hit.chosen) {
      const moving = ssChosen();
      ssDraft = {
        kind: "move",
        x0: e.offsetX,
        y0: e.offsetY,
        p0: p,
        moved: false,
        shapes: moving,
        orig: moving.map((s) => s.pts.map((q) => ({ t: q.t, f: q.f }))),
      };
      $("specI").style.cursor = "grabbing";
    }
    ssUpdateUi();
    render();
    return true;
  }
  if (ssTool === "curve") {
    if (!ssDraft || ssDraft.kind !== "curve") {
      ssDraft = { kind: "curve", pts: [p], add: e.shiftKey };
    } else {
      const first = ssDraft.pts[0];
      const near = Math.hypot(ssX(first.t, g) - e.offsetX, ssY(first.f, g) - e.offsetY) <= 8;
      if (near && ssDraft.pts.length >= 3) ssCloseCurve();
      else ssDraft.pts.push(p);
    }
    render();
    return true;
  }
  ssDraft = {
    kind: ssTool,
    pts: [p],
    add: e.shiftKey,
    x0: e.offsetX,
    y0: e.offsetY,
    moved: false,
    t: p.t,
    anchored: ssTool === "lasso" && ssLassoAnchored(),
  };
  if (ssTool === "brush") {
    ssDraft.rt = (ssBrushPx * viewDur) / g.W;
    ssDraft.rf = (ssBrushPx * (fvMax - fvMin)) / g.H;
  }
  return true;
}

function ssMouseMove(e, src) {
  if (!ssActive(src)) {
    if (ssHover) {
      ssHover = null;
      if (rawSamples) render();
    }
    return false;
  }
  const g = ssGeom();
  ssHover = { x: e.offsetX, y: e.offsetY };
  // The time tool's hover code sets the cursor on both canvases; take it back.
  const d = ssDraft;
  $("specI").style.cursor =
    d && d.kind === "move" ? "grabbing" : ssCursorFor(ssTool, ssTool === "hand" && !!ssShapeAt(e.offsetX, e.offsetY, g));
  if (d && d.kind !== "curve") {
    if (e.buttons === 0) {
      ssDraft = null; // released outside the canvas
      render();
      return true;
    }
    if (Math.hypot(e.offsetX - d.x0, e.offsetY - d.y0) > 3) d.moved = true;
    const p = ssPt(e, g);
    if (d.kind === "move") {
      if (d.moved) {
        const dt = p.t - d.p0.t,
          df = p.f - d.p0.f;
        d.shapes.forEach((s, i) => {
          s.pts = d.orig[i].map((q) => ({ t: q.t + dt, f: q.f + df }));
        });
        ssUpdateUi();
      }
    } else if (d.kind === "rect") d.pts[1] = p;
    else if (d.kind === "lasso" && d.anchored) {
      const last = d.pts[d.pts.length - 1];
      if (Math.abs(ssX(last.t, g) - e.offsetX) >= 2 || Math.abs(ssY(last.f, g) - e.offsetY) >= 2) ssAnchorPush(d, p);
    } else {
      const last = d.pts[d.pts.length - 1];
      const step = d.kind === "brush" ? Math.max(1, ssBrushPx / 3) : 2;
      if (Math.hypot(ssX(last.t, g) - e.offsetX, ssY(last.f, g) - e.offsetY) >= step) d.pts.push(p);
    }
  }
  render();
  return true;
}

function ssMouseUp(e, src) {
  if (!ssActive(src)) return false;
  const d = ssDraft;
  if (!d || d.kind === "curve") return true;
  ssDraft = null;
  if (d.kind === "move") {
    $("specI").style.cursor = "grab";
    if (d.moved) log(`Moved ${d.shapes.length} shape${d.shapes.length > 1 ? "s" : ""}.`, "ok");
    render();
    return true;
  }
  if (!d.moved) {
    // A click: playhead here, selection cleared (time selection too).
    ssShapes = [];
    if (ppSel) ppSel = null;
    seekTo(d.t);
    updatePpSelReadout();
    render();
    return true;
  }
  if (d.kind === "rect") {
    const [a, b] = [d.pts[0], d.pts[1] || d.pts[0]];
    ssCommit(
      { kind: "poly", pts: [{ t: a.t, f: a.f }, { t: b.t, f: a.f }, { t: b.t, f: b.f }, { t: a.t, f: b.f }] },
      d.add,
    );
  } else if (d.kind === "lasso" && d.anchored) {
    if (d.pts.length >= 2) ssCommit({ kind: "poly", pts: ssAnchoredPoly(d.pts) }, d.add);
    else render();
  } else if (d.kind === "lasso") {
    if (d.pts.length >= 3) ssCommit({ kind: "poly", pts: d.pts }, d.add);
    else render();
  } else if (d.kind === "brush") {
    ssCommit({ kind: "brush", pts: d.pts, rt: d.rt, rf: d.rf }, d.add);
  }
  return true;
}

function ssDblClick(e, src) {
  if (!ssActive(src) || !ssDraft || ssDraft.kind !== "curve") return false;
  // The double-click's two mousedowns each added a point; drop the repeat.
  const pts = ssDraft.pts;
  const g = ssGeom();
  while (
    pts.length > 1 &&
    Math.hypot(ssX(pts[pts.length - 1].t, g) - ssX(pts[pts.length - 2].t, g), ssY(pts[pts.length - 1].f, g) - ssY(pts[pts.length - 2].f, g)) < 4
  )
    pts.pop();
  ssCloseCurve();
  return true;
}

function ssCloseCurve() {
  const d = ssDraft;
  ssDraft = null;
  if (!d || d.pts.length < 3) {
    render();
    return;
  }
  ssCommit({ kind: "poly", pts: ssSmoothClosed(d.pts) }, d.add);
}

function ssMouseLeave() {
  if (ssHover) {
    ssHover = null;
    if (rawSamples) render();
  }
}

// Enter / Backspace / Esc while drawing a curve; Esc also clears a finished
// selection. Returns true when it used the key.
function ssKey(e) {
  if (typeof viewerMode === "undefined" || viewerMode !== "preprocess") return false;
  const tag = e.target && e.target.tagName;
  if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || (e.target && e.target.isContentEditable)) return false;
  if (ssDraft && ssDraft.kind === "curve") {
    if (e.key === "Enter") ssCloseCurve();
    else if (e.key === "Backspace") {
      ssDraft.pts.pop();
      if (!ssDraft.pts.length) ssDraft = null;
      render();
    } else if (e.key === "Escape") {
      ssDraft = null;
      render();
    } else return false;
    return true;
  }
  if ((e.key === "Delete" || e.key === "Backspace") && ssChosen().length) return ssDeleteChosen();
  if (e.key === "Escape" && ssChosen().length) {
    ssShapes.forEach((s) => delete s.chosen);
    ssUpdateUi();
    render();
    return true;
  }
  if (e.key === "Escape" && ssShapes.length) {
    ssClearShapes();
    updatePpSelReadout();
    return true;
  }
  return false;
}
document.addEventListener(
  "keydown",
  (e) => {
    const t = $("maintab-preprocess");
    if (!t || !t.classList.contains("active")) return;
    if (ssKey(e)) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  },
  true,
);

// ── Drawing ──────────────────────────────────────────────────────────────
// Fills are drawn opaque on a scratch canvas and composited once, so
// overlapping shapes don't stack up darker.
let _ssScratch = null;

// A mask's grid as a canvas in the given colour: the filled cells, or only
// its edge cells (set, with a 4-neighbour unset) for an outline. Cached on
// the shape per colour; the cache is not enumerable, so it stays out of
// the edit chain's JSON.
function ssMaskCanvas(s, color, edge) {
  if (!s._mc) Object.defineProperty(s, "_mc", { value: new Map(), enumerable: false, writable: true });
  const key = color + (edge ? "|e" : "") + "|" + s.bits.length;
  let cv = s._mc.get(key);
  if (cv) return cv;
  const raw = atob(s.bits);
  const on = (i) => (raw.charCodeAt(i >> 3) >> (i & 7)) & 1;
  const { w, h } = s;
  cv = document.createElement("canvas");
  cv.width = w;
  cv.height = h;
  const c = cv.getContext("2d");
  const img = c.createImageData(w, h);
  for (let r = 0; r < h; r++)
    for (let col = 0; col < w; col++) {
      const i = r * w + col;
      if (!on(i)) continue;
      if (
        edge &&
        r > 0 && r < h - 1 && col > 0 && col < w - 1 &&
        on(i - 1) && on(i + 1) && on(i - w) && on(i + w)
      )
        continue;
      img.data[i * 4 + 3] = 255;
    }
  c.putImageData(img, 0, 0);
  c.globalCompositeOperation = "source-in";
  c.fillStyle = color;
  c.fillRect(0, 0, w, h);
  s._mc.set(key, cv);
  return cv;
}
// Draw a mask through the same t/f -> x/y mapping as the other shapes.
function ssPaintMask(ctx, s, toXY, edge, color) {
  const a = s.pts[0];
  const [xa, ya] = toXY(a);
  const [xb] = toXY({ t: a.t + s.w * s.dt, f: a.f });
  const yb = toXY({ t: a.t, f: a.f + s.h * s.df })[1];
  const cv = ssMaskCanvas(s, color || String(ctx.fillStyle), edge);
  ctx.save();
  ctx.translate(xa, ya);
  ctx.scale((xb - xa) / s.w, (yb - ya) / s.h);
  ctx.drawImage(cv, 0, 0);
  ctx.restore();
}
function ssPaintShapes(ctx, shapes, g, toXY) {
  shapes.forEach((s) => {
    if (s.kind === "poly") {
      if (s.pts.length < 2) return;
      ctx.beginPath();
      s.pts.forEach((p, i) => {
        const [x, y] = toXY(p);
        if (i) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
      });
      ctx.closePath();
      ctx.fill();
    } else if (s.kind === "mask") {
      ssPaintMask(ctx, s, toXY, false);
    } else if (s.kind === "brush") {
      // An ellipse in pixels when the zoom has changed since painting:
      // squash y so the stroke is round, draw, then unsquash.
      const [x0] = toXY({ t: 0, f: 0 });
      const rx = Math.abs(toXY({ t: s.rt, f: 0 })[0] - x0);
      const ry = Math.abs(toXY({ t: 0, f: s.rf })[1] - toXY({ t: 0, f: 0 })[1]);
      if (!(rx > 0) || !(ry > 0)) return;
      const k = rx / ry;
      ctx.save();
      ctx.scale(1, 1 / k);
      ctx.lineWidth = 2 * rx;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      s.pts.forEach((p, i) => {
        const [x, y] = toXY(p);
        if (i) ctx.lineTo(x, y * k);
        else ctx.moveTo(x, y * k);
      });
      if (s.pts.length === 1) {
        const [x, y] = toXY(s.pts[0]);
        ctx.lineTo(x + 0.01, y * k);
      }
      ctx.stroke();
      ctx.restore();
    }
  });
}

function ssDrawOverlay(ctx, W, H, src) {
  if (typeof viewerMode === "undefined" || viewerMode !== "preprocess") return;
  const g = { W, H };
  if (src === "wave") {
    // The waveform shows the spectral selection's time span.
    if (!ssShapes.length) return;
    const x = ssExtent(ssShapes);
    const xa = ssX(x.t0, g),
      xb = ssX(x.t1, g);
    ctx.save();
    ctx.globalAlpha = 0.1;
    ctx.fillStyle = "#58a6ff";
    ctx.fillRect(Math.max(0, xa), 0, Math.min(W, xb) - Math.max(0, xa), H);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = "rgba(88,166,255,.7)";
    ctx.setLineDash([4, 4]);
    [xa, xb].forEach((xx) => {
      ctx.beginPath();
      ctx.moveTo(xx, 0);
      ctx.lineTo(xx, H);
      ctx.stroke();
    });
    ctx.restore();
    return;
  }
  const toXY = (p) => [ssX(p.t, g), ssY(p.f, g)];
  const shapes = ssShapes.slice();
  const d = ssDraft;
  if (d && d.kind === "rect" && d.pts[1]) {
    const [a, b] = d.pts;
    shapes.push({ kind: "poly", pts: [a, { t: b.t, f: a.f }, b, { t: a.t, f: b.f }] });
  } else if (d && d.kind === "lasso" && d.anchored && d.pts.length >= 2)
    shapes.push({ kind: "poly", pts: ssAnchoredPoly(d.pts) });
  else if (d && d.kind === "lasso" && !d.anchored) shapes.push({ kind: "poly", pts: d.pts });
  else if (d && d.kind === "brush") shapes.push({ kind: "brush", pts: d.pts, rt: d.rt, rf: d.rf });

  // Chosen shapes (Hand tool) are amber, the rest blue.
  const BLUE = "#58a6ff",
    AMBER = "#ffb020";
  if (shapes.length) {
    if (!_ssScratch) _ssScratch = document.createElement("canvas");
    _ssScratch.width = W;
    _ssScratch.height = H;
    const sc = _ssScratch.getContext("2d");
    [false, true].forEach((chosen) => {
      const part = shapes.filter((s) => !!s.chosen === chosen);
      if (!part.length) return;
      sc.clearRect(0, 0, W, H);
      sc.fillStyle = sc.strokeStyle = chosen ? AMBER : BLUE;
      ssPaintShapes(sc, part, g, toXY);
      ctx.save();
      ctx.globalAlpha = chosen ? 0.38 : 0.3;
      ctx.drawImage(_ssScratch, 0, 0);
      ctx.restore();
    });
    // Outline polygons so the edge is exact.
    ctx.save();
    shapes.forEach((s) => {
      ctx.strokeStyle = s.chosen ? AMBER : BLUE;
      ctx.lineWidth = s.chosen ? 2 : 1.5;
      if (s.kind === "mask") {
        ctx.save();
        ctx.imageSmoothingEnabled = false;
        ssPaintMask(ctx, s, toXY, true, s.chosen ? AMBER : BLUE);
        ctx.restore();
        return;
      }
      if (s.kind !== "poly" || s.pts.length < 2) return;
      ctx.beginPath();
      s.pts.forEach((p, i) => {
        const [x, y] = toXY(p);
        if (i) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
      });
      ctx.closePath();
      ctx.stroke();
    });
    ctx.restore();
  }

  // Curve in progress: the smooth shape so far, its points, and a preview
  // segment to the pointer.
  if (d && d.kind === "curve") {
    const pts = d.pts.slice();
    if (ssHover) pts.push(ssPt({ offsetX: ssHover.x, offsetY: ssHover.y }, g));
    ctx.save();
    ctx.strokeStyle = "#58a6ff";
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 4]);
    const poly = pts.length >= 3 ? ssSmoothClosed(pts) : pts;
    ctx.beginPath();
    poly.forEach((p, i) => {
      const [x, y] = toXY(p);
      if (i) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
    });
    if (pts.length >= 3) ctx.closePath();
    ctx.stroke();
    ctx.setLineDash([]);
    d.pts.forEach((p, i) => {
      const [x, y] = toXY(p);
      ctx.fillStyle = i === 0 ? "#ffd633" : "#58a6ff";
      ctx.fillRect(x - 3, y - 3, 6, 6);
    });
    ctx.restore();
  }

  // Brush ring under the pointer.
  if (ssTool === "brush" && ssHover && ssActive("spec")) {
    ctx.save();
    ctx.strokeStyle = "rgba(255,255,255,.85)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(ssHover.x, ssHover.y, ssBrushPx, 0, 2 * Math.PI);
    ctx.stroke();
    ctx.restore();
  }
}

// ── Gain fader ───────────────────────────────────────────────────────────
function ssGainDb() {
  const v = parseFloat($("gainDb").value);
  return isFinite(v) ? Math.max(-60, Math.min(12, v)) : 0;
}
function onGainSlider() {
  $("gainDb").value = $("gainSlider").value;
}
function onGainNumber() {
  const v = ssGainDb();
  $("gainSlider").value = String(v);
}
function resetGainFader() {
  $("gainDb").value = "0";
  $("gainSlider").value = "0";
}

// Frequency on the displayed axis -> frequency where a chain edit runs,
// i.e. before the frequency drop (which main.js applies after the loop).
function ssUndoFreqDrop(f) {
  const fd = audioEdits.find((e) => e.type === "freqdrop");
  if (!fd) return f;
  if (fd.mode === "shift") return f + fd.shiftHz;
  const r = freqDropRatio(fd);
  return r > 0 ? f / r : f;
}
function ssUndoFreqDropSpan(rf) {
  const fd = audioEdits.find((e) => e.type === "freqdrop");
  if (!fd || fd.mode === "shift") return rf;
  const r = freqDropRatio(fd);
  return r > 0 ? rf / r : rf;
}

// Shapes on the viewer -> shapes on the edit chain's timeline: the noise
// padding taken off the time, the frequency drop undone.
function ssChainShapes(list) {
  const pad = noisePadLens().head;
  return list.map((s) => {
    const o = {
      kind: s.kind,
      pts: s.pts.map((p) => ({ t: p.t - pad, f: ssUndoFreqDrop(p.f) })),
    };
    if (s.kind === "brush") {
      o.rt = s.rt;
      o.rf = ssUndoFreqDropSpan(s.rf);
    }
    if (s.kind === "mask") {
      if (s.n) o.n = s.n;
      o.dt = s.dt;
      o.df = ssUndoFreqDropSpan(s.df);
      o.w = s.w;
      o.h = s.h;
      o.bits = s.bits;
    }
    return o;
  });
}

function applyGainFader() {
  if (!origSamples || !rawSamples) {
    log("Load audio first", "warn");
    return;
  }
  if (trimMode) {
    ppWarn("Confirm or cancel the trim first (Trim mode is open).");
    return;
  }
  const db = ssGainDb();
  if (db === 0) {
    ppWarn("The fader is at 0 dB, so nothing would change.");
    return;
  }
  let ed;
  let what;
  if (ssShapes.length) {
    const nChosen = ssChosen().length;
    const shapes = ssChainShapes(ssTargetShapes());
    // STFT size: the viewer's own FFT size, so the selection is processed at
    // the resolution it was drawn on (kept within sensible bounds).
    const n = Math.max(256, Math.min(4096, parseInt($("fftSize").value, 10) || 1024));
    ed = { type: "gain", db, scope: "spec", shapes, n };
    what = nChosen ? `${nChosen} chosen shape${nChosen > 1 ? "s" : ""}` : "the spectral selection";
  } else if (ppSel && ppSel.t1 > ppSel.t0) {
    const s = ppSelOnChainTimeline(false);
    if (!s) return;
    ed = { type: "gain", db, scope: "time", t0: s.t0, t1: s.t1 };
    what = `${ppSel.t0.toFixed(3)}–${ppSel.t1.toFixed(3)} s`;
  } else {
    ed = { type: "gain", db, scope: "all" };
    what = "the whole recording";
  }
  // Keep the selection on screen after the rebuild, so the fader can be
  // applied again (e.g. another −6 dB) without re-drawing it.
  const keepShapes = ssShapes,
    keepSel = ppSel;
  audioEdits.push(ed);
  withBusy("Applying gain…", async () => {
    await busyTick();
    rebuildAudioFromEdits({ resetView: false });
  }).then(() => {
    if (ed.scope !== "all") {
      ssShapes = keepShapes;
      ppSel = keepSel;
      updatePpSelReadout();
      render();
    }
    const nm = audioEdits.some((e) => e.type === "normalize");
    log(
      `Gain ${db > 0 ? "+" : ""}${db} dB applied to ${what}.` +
        (nm && ed.scope === "all" ? " Note: Normalize runs after it and sets the final level." : ""),
      "ok",
    );
  });
}

function ppUndoGain() {
  const i = audioEdits.map((e) => e.type).lastIndexOf("gain");
  if (i < 0) return;
  audioEdits.splice(i, 1);
  rebuildAudioFromEdits({ resetView: false });
  log("Gain change undone.", "ok");
}

// ── DSP ──────────────────────────────────────────────────────────────────
// Called by main.js's rebuildAudioFromEdits for each "gain" edit, in chain
// order. Returns a NEW array.
function applyGainEdit(sig, sr, ed) {
  const g = Math.pow(10, ed.db / 20);
  const out = Float32Array.from(sig);
  const n = out.length;
  if (ed.scope === "all") {
    for (let i = 0; i < n; i++) out[i] *= g;
    return out;
  }
  if (ed.scope === "time") {
    const i0 = Math.max(0, Math.round(ed.t0 * sr)),
      i1 = Math.min(n, Math.round(ed.t1 * sr));
    if (i1 <= i0) return out;
    // 3 ms raised-cosine ramps just inside the edges, so the step in level
    // doesn't click.
    const R = Math.max(1, Math.min(Math.round(0.003 * sr), Math.floor((i1 - i0) / 2)));
    for (let i = i0; i < i1; i++) {
      const d = Math.min(i - i0, i1 - 1 - i);
      const w = d >= R ? 1 : 0.5 - 0.5 * Math.cos((Math.PI * (d + 0.5)) / R);
      out[i] *= 1 + (g - 1) * w;
    }
    return out;
  }
  if (ed.scope === "spec") return applySpectralGain(out, sr, ed.shapes, g, ed.n || 1024);
  return out;
}

// Short-time Fourier transform (sine window, 50% overlap — the squared
// window sums to 1, so bins left at gain 1 reconstruct the input exactly),
// each bin scaled by 1 + (g − 1)·mask. The mask is the shapes rasterised on
// a canvas laid over the frame × bin grid; its anti-aliased edges give a
// soft boundary. Only the stretch the shapes cover (plus two frames either
// side) is transformed.
// makeNoise (optional): (L) => Float32Array(L) of replacement sound for the
// processed stretch. When given, masked bins become a mix of the signal and
// that sound's bins, X·(1 − m) + Z·m, instead of X scaled by the gain —
// that is the spectral Vanish.
function applySpectralGain(x, sr, shapes, g, N, makeNoise) {
  const n = x.length;
  if (!shapes || !shapes.length || !n) return x;
  const hop = N >> 1,
    half = N >> 1;
  const ext = ssExtent(shapes);
  const a = Math.max(0, Math.floor(ext.t0 * sr) - 2 * N),
    b = Math.min(n, Math.ceil(ext.t1 * sr) + 2 * N);
  if (b <= a) return x;
  const L = b - a;
  const F = Math.ceil((L + hop) / hop) + 1; // frames, first starts at -hop
  // Frame fi starts at s = -hop + fi·hop (segment samples) and is centred
  // on segment sample s + N/2.
  const fiOfT = (t) => (t * sr - a - N / 2 + hop) / hop;
  const binOfF = (f) => (f * N) / sr;
  const MAXW = 8192;
  const cw = Math.min(F, MAXW),
    kx = cw / F;
  const ch = half + 1;
  const cv = document.createElement("canvas");
  cv.width = cw;
  cv.height = ch;
  const c = cv.getContext("2d");
  c.fillStyle = c.strokeStyle = "#fff";
  const toXY = (p) => [(fiOfT(p.t) + 0.5) * kx, binOfF(p.f) + 0.5];
  ssPaintShapes(c, shapes, null, toXY);
  const img = c.getImageData(0, 0, cw, ch).data;
  const maskAt = (fi, k) => img[(k * cw + Math.min(cw - 1, Math.floor(fi * kx))) * 4 + 3] / 255;

  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = Math.sin((Math.PI * (i + 0.5)) / N);
  const acc = new Float64Array(L);
  const re = new Float64Array(N),
    im = new Float64Array(N);
  const z = makeNoise ? makeNoise(L) : null;
  const zr = new Float64Array(N),
    zi = new Float64Array(N);
  for (let fi = 0; fi < F; fi++) {
    const s = -hop + fi * hop;
    if (s >= L) break;
    for (let i = 0; i < N; i++) {
      const idx = s + i;
      re[i] = idx >= 0 && idx < L ? x[a + idx] * win[i] : 0;
      im[i] = 0;
    }
    fft(re, im, N);
    if (z) {
      for (let i = 0; i < N; i++) {
        const idx = s + i;
        zr[i] = idx >= 0 && idx < L ? z[idx] * win[i] : 0;
        zi[i] = 0;
      }
      fft(zr, zi, N);
      for (let k = 0; k <= half; k++) {
        const m = maskAt(fi, k);
        if (!m) continue;
        re[k] = re[k] * (1 - m) + zr[k] * m;
        im[k] = im[k] * (1 - m) + zi[k] * m;
        if (k > 0 && k < half) {
          re[N - k] = re[k];
          im[N - k] = -im[k];
        }
      }
      _ifft(re, im, N);
      for (let i = 0; i < N; i++) {
        const idx = s + i;
        if (idx >= 0 && idx < L) acc[idx] += re[i] * win[i];
      }
      continue;
    }
    for (let k = 0; k <= half; k++) {
      const m = maskAt(fi, k);
      if (!m) continue;
      const gk = 1 + (g - 1) * m;
      re[k] *= gk;
      im[k] *= gk;
      if (k > 0 && k < half) {
        re[N - k] *= gk;
        im[N - k] *= gk;
      }
    }
    _ifft(re, im, N);
    for (let i = 0; i < N; i++) {
      const idx = s + i;
      if (idx >= 0 && idx < L) acc[idx] += re[i] * win[i];
    }
  }
  for (let i = 0; i < L; i++) x[a + i] = acc[i];
  return x;
}

// ── Spectral Vanish ──────────────────────────────────────────────────────
// The selected region (shapes on the edit chain's timeline) is replaced by
// noise synthesised from the recording's own background profile (main.js's
// estimateNoiseProfile/synthNoise, as for a time-selection Vanish), blended
// in through the same soft mask the Gain fader uses. Everything outside the
// region is left exactly as it was. Called by main.js's applyVanish for an
// edit with scope "spec".
function applySpectralVanish(sig, sr, ed, prof) {
  const out = Float32Array.from(sig);
  return applySpectralGain(out, sr, ed.shapes, 1, ed.n || 1024, (L) => synthNoise(prof, L, ed.seed));
}

// The Vanish button with a spectral selection: the chosen shapes if any,
// else all of them. Returns false when nothing was done.
function ssVanishSpectral() {
  if (!ssShapes.length) return false;
  if (trimMode) {
    ppWarn("Confirm or cancel the trim first (Trim mode is open).");
    return false;
  }
  const nChosen = ssChosen().length;
  const shapes = ssChainShapes(ssTargetShapes());
  // Voice contours carry the FFT size they were found at; process at that
  // resolution so the outline and the processing match.
  const own = ssTargetShapes().find((sh) => sh.n);
  const n = own ? own.n : Math.max(256, Math.min(4096, parseInt($("fftSize").value, 10) || 1024));
  const keepShapes = ssShapes;
  audioEdits.push({ type: "vanish", scope: "spec", shapes, n, seed: Math.floor(Math.random() * 2147483647) });
  _vanishFailed = false;
  withBusy("Vanishing…", async () => {
    await busyTick();
    rebuildAudioFromEdits({ resetView: false });
  }).then(() => {
    if (_vanishFailed) {
      audioEdits.pop();
      rebuildAudioFromEdits({ resetView: false });
      ppWarn("Not enough quiet material to learn the background noise from (needs a few hundred ms without the target sound).");
      return;
    }
    ssShapes = keepShapes;
    updatePpSelReadout();
    render();
    log(
      `Replaced ${nChosen ? nChosen + " chosen shape" + (nChosen > 1 ? "s" : "") : "the spectral selection"} with matched background noise.`,
      "ok",
    );
  });
  return true;
}
