// ═══════════════════════════════════════════════════════════════════
// MULTI-MEAN SPECTRA
// Port of the Rthoptera Shiny app "multi_meanspectra_plotly". One wave:
// its oscillogram on top, brushable in time, and below it the mean power
// spectrum of the whole wave (black line) with the mean spectrum of every
// brushed stretch laid over it as a coloured filled area, so the spectra of
// e.g. the opening and closing strokes, or a male and a female, can be read
// against each other.
//
// The spectrum is a Welch power spectral density (see psdOf): Hann windows
// overlapping by half, power per Hz, averaged over the windows (mean or
// median). Up to 0.9.13 it was a port of seewave::meanspec (no overlap,
// averaged magnitudes); power per Hz is what lets recordings at different
// sampling rates be averaged and compared, and what the Difference PSD
// below the spectra is built on.
//
// What carries over from the Shiny app:
//   - the oscillogram is min-max scaled to -1..1;
//   - a selection's spectrum is scaled by the square of the largest (scaled)
//     amplitude inside it, so a loud stroke draws a taller area than a quiet
//     one;
//   - the selections' colours come from the same colour-blind-safe palette,
//     and the brushed stretch is recoloured on the oscillogram.
// Differences: the frequency axis is in kHz (meanspec returns kHz; the Shiny
// app labels it Hz), and the figure is exported as PNG / SVG / CSV rather
// than as a plotly HTML page.
// ═══════════════════════════════════════════════════════════════════
(function () {
  const $ = (id) => document.getElementById(id);
  const NS = "http://www.w3.org/2000/svg";
  const MAX_SAMPLES = 40_000_000;
  const PALETTE = [
    "#0072B2",
    "#E69F00",
    "#009E73",
    "#CC79A7",
    "#F0E442",
    "#56B4E9",
    "#999999",
    "#D55E00",
  ];

  let msSamples = null;
  let msRate = 1;
  let msDur = 0;
  let msLabel = "";
  let msFileName = ""; // the brushed wave's file name, with its extension
  let msMin = 0; // waveform extremes, for the -1..1 scaling
  let msMax = 1;
  let msFull = null; // { freqs (kHz), amp } of the whole wave, window = msFullWl
  let msFullWl = 0;
  let msSels = []; // { id, name, t0, t1, color, spec }
  let msBrushColor = {}; // label -> colour in brush mode, stable per label
  let msNextId = 1;
  let msPending = null; // { t0, t1 } brushed, not yet added
  let msLibSelectedId = null;
  let msSvgEl = null;
  let msGeo = null; // plot geometry of the last draw, for the pointer handlers
  let msBV0 = 0; // time range shown on the brush-mode oscillogram (s)
  let msBV1 = 0;
  let msLastClick = 0; // for double-click-to-fit on the oscillogram

  // Table mode ("Label classes from selection tables")
  let msMode = "brush"; // "brush" | "tables"
  let msTables = []; // { id, name, stem, cols: {lower: original}, hasFile, libId (null = auto) }
  let msRows = []; // { id, tableId, t0, t1, file, lo, hi, raw: {lower: value}, label, edited, on, spec, specKey }
  let msNextTableId = 1;
  let msNextRowId = 1;
  let msLabelColKey = null; // lowercase header of the label column; "" = none
  let msClassColor = {}; // label -> colour, kept stable across recomputes
  let msClassOff = new Set(); // labels left out of the plot
  let msClassSpecs = []; // { label, color, n, freqs, amp, sd, cnt }
  let msPicked = new Set(); // row ids picked for bulk labelling
  let msLastPicked = null;
  const UNLABELLED = "(unlabelled)";

  const hannCache = {};
  function hann(n) {
    if (!hannCache[n]) {
      const w = new Float32Array(n);
      for (let i = 0; i < n; i++)
        w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
      hannCache[n] = w;
    }
    return hannCache[n];
  }

  // A plot title with light Markdown: *italic* or _italic_, **bold**,
  // ***both***, and \* to write a literal asterisk. A marker without a
  // partner is kept as text, and _ only counts at a word edge, so names
  // like Ind3_HAA stay as typed. Returns an SVG <text> of <tspan>s.
  function mdTitle(attrs, src) {
    const toks = [];
    let buf = "";
    const flush = () => {
      if (buf) toks.push({ s: buf });
      buf = "";
    };
    const word = (c) => !!c && /[\p{L}\p{N}]/u.test(c);
    for (let i = 0; i < src.length; i++) {
      const c = src[i];
      if (c === "\\" && i + 1 < src.length && /[*_\\]/.test(src[i + 1])) {
        buf += src[++i];
      } else if (c === "*") {
        let n = 1;
        while (src[i + n] === "*" && n < 3) n++;
        flush();
        if (n === 3) toks.push({ m: "**", s: "**" }, { m: "*", s: "*" });
        else toks.push({ m: n === 2 ? "**" : "*", s: "*".repeat(n) });
        i += n - 1;
      } else if (c === "_" && (!word(src[i - 1]) || !word(src[i + 1]))) {
        flush();
        toks.push({ m: "_", s: "_", open: !word(src[i - 1]), close: !word(src[i + 1]) });
      } else buf += c;
    }
    flush();
    // Pair the markers; the unpaired ones become text again.
    const open = {};
    toks.forEach((t, k) => {
      if (!t.m) return;
      const st = (open[t.m] = open[t.m] || []);
      const canClose = t.m !== "_" || t.close;
      const canOpen = t.m !== "_" || t.open;
      if (st.length && canClose) {
        toks[st.pop()].on = true;
        t.on = true;
      } else if (canOpen) st.push(k);
    });
    const el = svgEl("text", attrs);
    let bold = false,
      ital = false;
    toks.forEach((t) => {
      if (t.m && t.on) {
        if (t.m === "**") bold = !bold;
        else ital = !ital;
        return;
      }
      const ts = svgEl("tspan", {}, t.s);
      if (ital) ts.setAttribute("font-style", "italic");
      if (bold) ts.setAttribute("font-weight", 800);
      el.appendChild(ts);
    });
    return el;
  }

  function svgEl(tag, attrs, text) {
    const el = document.createElementNS(NS, tag);
    if (attrs) for (const k in attrs) el.setAttribute(k, attrs[k]);
    if (text != null) el.textContent = text;
    return el;
  }

  function num(id, fallback) {
    const v = parseFloat($(id)?.value);
    return isFinite(v) ? v : fallback;
  }

  // ── The spectrum estimator ────────────────────────────────────────
  // Welch's power spectral density: Hann windows of the chosen length,
  // overlapping by half, each window's power |X(f)|² scaled to a one-sided
  // density per Hz (1 / (fs · Σw²), doubled except at 0 Hz and Nyquist),
  // then averaged over the windows: the mean, or the median (robust to a
  // click or a gust in a few windows). A stretch shorter than one window is
  // zero-padded into a single window rather than refused.
  //
  // Being a density (per Hz), the values do not depend on the sampling rate
  // or the window length, so recordings at 44.1, 96 or 192 kHz can be put
  // on one frequency grid and averaged or compared directly.
  const MEDIAN_MAX_CELLS = 24_000_000; // windows × bins kept for a median

  function avgMode() {
    return $("msAvg")?.value === "median" ? "median" : "mean";
  }

  function psdOf(samples, rate, i0, i1, wl, avg) {
    const n = Math.max(1, i1 - i0);
    const hop = wl / 2;
    const frames = n <= wl ? 1 : Math.floor((n - wl) / hop) + 1;
    const bins = wl / 2 + 1;
    const win = hann(wl);
    let u = 0;
    for (let k = 0; k < wl; k++) u += win[k] * win[k];
    const scale = 1 / (rate * u);
    const med = avg === "median" && frames > 2 && frames * bins <= MEDIAN_MAX_CELLS;
    const store = med ? new Float32Array(frames * bins) : null;
    const acc = new Float64Array(bins);
    const re = new Float32Array(wl);
    const im = new Float32Array(wl);
    for (let f = 0; f < frames; f++) {
      re.fill(0);
      im.fill(0);
      const start = i0 + f * hop;
      const len = Math.min(wl, i1 - start);
      for (let k = 0; k < len; k++) re[k] = samples[start + k] * win[k];
      fft(re, im, wl);
      for (let b = 0; b < bins; b++) {
        const p = (re[b] * re[b] + im[b] * im[b]) * scale * (b > 0 && b < bins - 1 ? 2 : 1);
        if (store) store[f * bins + b] = p;
        else acc[b] += p;
      }
    }
    if (store) {
      const col = new Float32Array(frames);
      const mid = frames >> 1;
      for (let b = 0; b < bins; b++) {
        for (let f = 0; f < frames; f++) col[f] = store[f * bins + b];
        col.sort();
        acc[b] = frames % 2 ? col[mid] : (col[mid - 1] + col[mid]) / 2;
      }
    } else for (let b = 0; b < bins; b++) acc[b] /= frames;
    const freqs = new Float64Array(bins);
    for (let b = 0; b < bins; b++) freqs[b] = (b * rate) / wl / 1000;
    return { freqs, psd: acc, dfHz: rate / wl, nyq: rate / 2000, median: !!store };
  }

  // Brush mode: the PSD of a stretch of the loaded wave, with `amp` the
  // PSD scaled to a maximum of 1 for drawing.
  function meanSpectrum(i0, i1, wl) {
    const sp = psdOf(msSamples, msRate, i0, i1, wl, avgMode());
    let mx = 0;
    for (let b = 0; b < sp.psd.length; b++) if (sp.psd[b] > mx) mx = sp.psd[b];
    sp.amp = new Float64Array(sp.psd.length);
    if (mx > 0) for (let b = 0; b < sp.psd.length; b++) sp.amp[b] = sp.psd[b] / mx;
    return sp;
  }

  // The y axis of the spectra: relative power (the tallest curve peaks at
  // 1), or the same in dB, cut off DB_FLOOR below the peak.
  const DB_FLOOR = -60;
  function yScale() {
    const db = $("msScale")?.value === "db";
    return db
      ? { db, lo: DB_FLOOR, label: "Relative power (dB)", T: (v) => (v > 0 ? 10 * Math.log10(v) : -Infinity) }
      : { db, lo: 0, label: "Relative power", T: (v) => v };
  }

  // A class's size for the legend: recordings and selections, or selections.
  function nText(c) {
    const w = unitWord();
    return w ? `${c.nUnits} ${w}, ${c.n} sel` : `n=${c.n}`;
  }

  function wl() {
    return parseInt($("msWl")?.value, 10) || 4096;
  }

  function scaled(a) {
    const r = msMax - msMin;
    return r > 0 ? (2 * (a - msMin)) / r - 1 : 0;
  }

  // Largest scaled amplitude in [t0, t1]. A selection's spectrum (scaled to
  // a maximum of 1) is multiplied by its square, so a loud stroke draws a
  // taller area than a quiet one, in power as the spectrum is.
  function peakScaled(t0, t1) {
    const i0 = Math.max(0, Math.floor(t0 * msRate));
    const i1 = Math.min(msSamples.length, Math.ceil(t1 * msRate));
    let mx = -Infinity;
    for (let i = i0; i < i1; i++) if (msSamples[i] > mx) mx = msSamples[i];
    return scaled(mx);
  }

  function selectionSpectrum(t0, t1) {
    const i0 = Math.max(0, Math.floor(t0 * msRate));
    const i1 = Math.min(msSamples.length, Math.ceil(t1 * msRate));
    const sp = meanSpectrum(i0, i1, wl());
    const k = Math.max(0, peakScaled(t0, t1));
    for (let b = 0; b < sp.amp.length; b++) sp.amp[b] *= k * k;
    return sp;
  }

  async function computeFull() {
    const w = wl();
    const run = () => {
      msFull = meanSpectrum(0, msSamples.length, w);
      msFullWl = w;
    };
    if (msSamples.length > 1_500_000 && typeof withBusy === "function")
      await withBusy("Mean spectrum…", async () => run());
    else run();
  }

  // ── Loading ───────────────────────────────────────────────────────
  async function msSetWave(samples, rate, label) {
    if (samples.length > MAX_SAMPLES) {
      alert(
        `This wave has ${samples.length.toLocaleString()} samples; files over ` +
          `${MAX_SAMPLES.toLocaleString()} are refused. Trim it first.`,
      );
      return;
    }
    msSamples = samples;
    msRate = rate;
    msDur = samples.length / rate;
    msLabel = label;
    let mn = Infinity,
      mx = -Infinity;
    for (let i = 0; i < samples.length; i++) {
      const v = samples[i];
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    msMin = mn;
    msMax = mx;
    msSels = [];
    msBrushColor = {};
    msPending = null;
    msBV0 = 0;
    msBV1 = msDur;
    $("msWaveInfo").textContent = `${label} — ${msDur.toFixed(3)}s @ ${rate} Hz`;
    if (!$("msTitle").value) $("msTitle").value = "";
    await computeFull();
    msUpdateUi();
    msDraw();
  }

  // Brush mode follows the active recording in the Loaded Audio panel
  // (main.js's plotFollowActive) — no picker of its own. The wave panel is
  // hidden in table mode, so nothing is loaded there.
  function msRenderLibPicker() {
    if (typeof plotFollowActive === "function")
      plotFollowActive({
        pickerId: "msLibPicker",
        viewId: "msPanelWave",
        loadedId: msLibSelectedId,
        loadedLabel: msLabel,
        hasWork: () => msSels.length > 0,
        workLost: typeof window.t === "function"
          ? window.t("Its brushed selections will be lost.")
          : "Its brushed selections will be lost.",
        load: (entry) => {
          const ok = entry.samples.length <= MAX_SAMPLES;
          msSetWave(entry.samples, entry.rate, entry.name.replace(/\.[a-z0-9]{1,5}$/i, ""));
          if (ok) {
            msLibSelectedId = entry.id;
            msFileName = entry.name;
          }
          msRenderLibPicker();
        },
      });
    // Recordings added or closed change which table rows can be matched.
    if (msTables.length) {
      if (msMode === "tables") msRecompute();
      else msRenderTables();
    }
  }

  // ── Controls ──────────────────────────────────────────────────────
  function msOnNameChoice() {
    const custom = $("msSelNameCustom");
    if (custom)
      custom.style.display = $("msSelName").value === "Custom..." ? "" : "none";
  }

  function msUpdateUi() {
    if (msMode === "tables") return msUpdateTablesUi();
    const has = !!msSamples;
    renderLayers();
    ["btnMsAdd", "btnMsClear", "btnMsExport"].forEach((id) => {
      const b = $(id);
      if (b) b.disabled = !has;
    });
    ["btnMsZoomIn", "btnMsZoomOut", "btnMsZoomFit"].forEach((id) => {
      const b = $(id);
      if (b) b.disabled = !has;
    });
    const zs = $("btnMsZoomSel");
    if (zs) zs.disabled = !has || !(msPending || msSels.length);
    const add = $("btnMsAdd");
    if (add) add.disabled = !has || !msPending;
    const clr = $("btnMsClear");
    if (clr) clr.disabled = !msSels.length;
    const sv = $("btnMsSaveAnnot");
    if (sv) sv.disabled = !msSels.length;
    const pend = $("msPendingInfo");
    if (pend)
      pend.textContent = msPending
        ? `Brushed ${msPending.t0.toFixed(3)}–${msPending.t1.toFixed(3)} s`
        : "Drag on the oscillogram to brush a stretch";
    const list = $("msSelList");
    if (!list) return;
    list.innerHTML = "";
    if (!msSels.length) {
      list.innerHTML =
        '<div style="color: var(--txt2); font-size: 11px">No selections yet.</div>';
      return;
    }
    // List order is plotting order: labels are pooled in order of first
    // appearance here (brushGroups), which sets the spectrum draw order
    // (first drawn underneath), the legend and the CSV columns.
    msSels.forEach((s, idx) => {
      const row = document.createElement("div");
      row.style.cssText =
        "display:flex;align-items:center;gap:4px;font-size:11px;padding:1px 0";
      const mv = "font-size:9px;padding:0 4px;line-height:14px";
      row.innerHTML =
        `<button data-act="color" style="width:14px;height:14px;padding:0;border:1px solid #888;border-radius:3px;background:${s.color};flex-shrink:0;cursor:pointer"></button>` +
        `<span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:text" title="${s.t0.toFixed(3)}–${s.t1.toFixed(3)} s · click to rename"></span>` +
        `<span style="color:var(--txt3)">${s.t0.toFixed(2)}–${s.t1.toFixed(2)}s</span>` +
        `<button data-act="up" title="Move up (plotted earlier, underneath)" style="${mv}" ${idx === 0 ? "disabled" : ""}>▲</button>` +
        `<button data-act="down" title="Move down (plotted later, on top)" style="${mv}" ${idx === msSels.length - 1 ? "disabled" : ""}>▼</button>` +
        `<button class="xbtn" data-act="rm" title="Remove" style="font-size:10px">×</button>`;
      const nameEl = row.children[1];
      nameEl.textContent = s.name;
      nameEl.onclick = () => editSelName(s, nameEl);
      const colBtn = row.querySelector('[data-act="color"]');
      colBtn.title = `${colorName(s.color)} — colour of “${s.name}” (every selection with this label); click to change`;
      colBtn.onclick = (ev) => {
        ev.stopPropagation();
        openColorPicker(colBtn, brushColorTarget(s.name));
      };
      row.querySelector('[data-act="up"]').onclick = () => msMoveSel(idx, -1);
      row.querySelector('[data-act="down"]').onclick = () => msMoveSel(idx, 1);
      row.querySelector('[data-act="rm"]').onclick = () => {
        msSels = msSels.filter((x) => x.id !== s.id);
        msUpdateUi();
        msDraw();
      };
      list.appendChild(row);
    });
  }

  // Swap a selection with its neighbour. When the selections share a label
  // the plot doesn't change (they are pooled into one spectrum); otherwise
  // the label that now comes first in the list is drawn first.
  function msMoveSel(i, dir) {
    const j = i + dir;
    if (i < 0 || j < 0 || j >= msSels.length) return;
    [msSels[i], msSels[j]] = [msSels[j], msSels[i]];
    msUpdateUi();
    msDraw();
  }

  // Rename a selection in place: Enter or leaving the box keeps the new
  // label, Esc cancels. The selection takes its new label's colour and is
  // pooled with that label's other selections. The suggestions are the
  // labels in use plus the preset names.
  function editSelName(s, nameEl) {
    const inp = document.createElement("input");
    inp.type = "text";
    inp.value = s.name;
    inp.style.cssText = "flex:1;min-width:0;font-size:11px;padding:0 3px";
    let dl = $("msSelNameList");
    if (!dl) {
      dl = document.createElement("datalist");
      dl.id = "msSelNameList";
      document.body.appendChild(dl);
    }
    const presets = [...($("msSelName")?.options || [])]
      .map((o) => o.value)
      .filter((v) => v !== "Custom...");
    dl.innerHTML = "";
    [...new Set(msSels.map((x) => x.name).concat(presets))].forEach((v) => {
      const o = document.createElement("option");
      o.value = v;
      dl.appendChild(o);
    });
    inp.setAttribute("list", "msSelNameList");
    let done = false;
    const finish = (save) => {
      if (done) return;
      done = true;
      const name = inp.value.trim();
      if (save && name && name !== s.name) {
        s.name = name;
        s.color = brushColorOf(name);
        msDraw();
      }
      msUpdateUi();
    };
    inp.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") finish(true);
      else if (ev.key === "Escape") finish(false);
      ev.stopPropagation();
    });
    inp.addEventListener("blur", () => finish(true));
    nameEl.replaceWith(inp);
    inp.focus();
    inp.select();
  }

  // nameGiven: from a label chip over the oscillogram.
  async function msAddSelection(nameGiven) {
    if (!msSamples || !msPending) return;
    let name = typeof nameGiven === "string" ? nameGiven : $("msSelName").value;
    if (name === "Custom...") name = ($("msSelNameCustom").value || "").trim() || "selection";
    const t0 = Math.round(msPending.t0 * 1000) / 1000;
    const t1 = Math.round(msPending.t1 * 1000) / 1000;
    if (!(t1 > t0)) {
      alert("The selection is invalid. Please try again.");
      return;
    }
    const sel = {
      id: msNextId++,
      name,
      t0,
      t1,
      color: brushColorOf(name),
      spec: selectionSpectrum(t0, t1),
    };
    msSels.push(sel);
    msPending = null;
    msUpdateUi();
    msDraw();
  }

  // One colour per label: a label keeps the colour it was first given, even
  // after its selections are removed and added again; a new label takes the
  // first palette colour no other label holds.
  function brushColorOf(name) {
    if (!msBrushColor[name]) {
      const used = new Set(Object.values(msBrushColor));
      const free = PALETTE.find((c) => !used.has(c));
      msBrushColor[name] =
        free || PALETTE[Object.keys(msBrushColor).length % PALETTE.length];
    }
    return msBrushColor[name];
  }

  // Selections pooled by label, in order of first appearance. A label's
  // spectrum is the bin-by-bin mean of its selections' spectra (each one
  // the normalised meanspec scaled by its peak amplitude, as for a single
  // selection), so one selection draws exactly as before.
  function brushGroups() {
    const byName = new Map();
    msSels.forEach((s) => {
      const key = groupOf(s.name);
      let g = byName.get(key);
      if (!g) {
        g = { name: key, color: key === s.name ? s.color : brushColorOf(key), n: 0, sels: [] };
        byName.set(key, g);
      }
      g.n++;
      g.sels.push(s);
    });
    return [...byName.values()].map((g) => {
      const f = g.sels[0].spec.freqs;
      const amp = new Float64Array(f.length);
      const sd = new Float64Array(f.length);
      g.sels.forEach((s) => {
        for (let b = 0; b < amp.length; b++) amp[b] += s.spec.amp[b];
      });
      for (let b = 0; b < amp.length; b++) amp[b] /= g.n;
      // Sample SD across the label's selections (0 for a single one).
      if (g.n > 1) {
        g.sels.forEach((s) => {
          for (let b = 0; b < sd.length; b++) sd[b] += (s.spec.amp[b] - amp[b]) ** 2;
        });
        for (let b = 0; b < sd.length; b++) sd[b] = Math.sqrt(sd[b] / (g.n - 1));
      }
      g.spec = { freqs: f, amp, sd };
      return g;
    });
  }

  // ── Label layers (brush mode) ──
  // Extra columns for the saved annotations: each layer has a name (e.g.
  // Specimen, Section) and a value for each label (S1A → S1 and A). Values
  // are set per label, by hand or with Split labels, so nothing is guessed
  // at save time. Kept across waves: a new label only needs its values.
  let msLayers = []; // { name, vals: { label: value } }

  function brushLabels() {
    const out = [];
    msSels.forEach((s) => !out.includes(s.name) && out.push(s.name));
    return out;
  }

  // "S1A" → ["S1", "A"], "M3_closing" → ["M3", "closing"]: split after the
  // last digit; null for a label without a digit or with nothing after it.
  function splitLabel(l) {
    const m = /^(.*\d)(\D+)$/.exec(String(l).trim());
    if (!m) return null;
    const t = (x) => x.replace(/^[\s_.\-:]+|[\s_.\-:]+$/g, "");
    const a = t(m[1]),
      b = t(m[2]);
    return a && b ? [a, b] : null;
  }

  function msLayerSplit() {
    const labels = brushLabels();
    if (!labels.some((l) => splitLabel(l))) {
      alert("No label has a number followed by a type (as S1A or M3_closing), so there is nothing to split. Add the layers and type their values.");
      return;
    }
    const want = ["Specimen", "Type"];
    const layers = want.map((n, i) => {
      let L = msLayers[i];
      if (!L) msLayers.push((L = { name: n, vals: {} }));
      return L;
    });
    labels.forEach((l) => {
      const p = splitLabel(l);
      if (!p) return;
      layers.forEach((L, i) => !String(L.vals[l] || "").trim() && (L.vals[l] = p[i]));
    });
    renderLayers(true);
  }

  function msLayerAdd() {
    let n = msLayers.length + 1;
    while (msLayers.some((L) => L.name === "Layer " + n)) n++;
    msLayers.push({ name: "Layer " + n, vals: {} });
    renderLayers(true);
  }

  // Column names must not clash with each other or with the table's own.
  const RAVEN_COLS = ["selection", "view", "channel", "begin time (s)", "end time (s)", "low freq (hz)", "high freq (hz)", "delta time (s)", "delta freq (hz)", "begin file", "file offset (s)", "annotation"];
  function layerColumns() {
    const used = new Set(RAVEN_COLS);
    return msLayers.map((L, i) => {
      let base = String(L.name || "").replace(/[\t\r\n]+/g, " ").trim() || `Layer ${i + 1}`;
      let name = base,
        k = 2;
      while (used.has(name.toLowerCase())) name = `${base} ${k++}`;
      used.add(name.toLowerCase());
      return name;
    });
  }

  function renderLayers(force) {
    const box = $("msLayerList");
    if (!box) return;
    if (!force && box.contains(document.activeElement)) return;
    box.innerHTML = "";
    const labels = brushLabels();
    if (!msLayers.length) {
      box.appendChild(el("div", "color:var(--txt3);font-size:10px", "No extra layers: the file has the labels only."));
      return;
    }
    const cell = "width:70px;flex-shrink:0;font-size:11px;min-width:0";
    const head = el("div", "display:flex;gap:3px;align-items:center");
    head.appendChild(el("span", "flex:1;min-width:40px;font-size:10px;color:var(--txt3)", "Label"));
    msLayers.forEach((L, i) => {
      const wrapH = el("span", "display:flex;align-items:center;" + cell);
      const nm = document.createElement("input");
      nm.type = "text";
      nm.value = L.name;
      nm.title = "Name of this layer: the column name in the saved file";
      nm.style.cssText = "width:56px;font-size:10px;font-weight:600";
      nm.onchange = () => {
        L.name = nm.value.trim() || L.name;
        renderLayers(true);
      };
      const x = document.createElement("button");
      x.className = "xbtn";
      x.textContent = "×";
      x.title = "Remove this layer";
      x.style.fontSize = "10px";
      x.onclick = () => {
        msLayers.splice(i, 1);
        renderLayers(true);
      };
      wrapH.append(nm, x);
      head.appendChild(wrapH);
    });
    box.appendChild(head);
    if (!labels.length) {
      box.appendChild(el("div", "color:var(--txt3);font-size:10px", "Add selections to fill in their values."));
      return;
    }
    labels.forEach((l) => {
      const row = el("div", "display:flex;gap:3px;align-items:center");
      const name = el("span", "flex:1;min-width:40px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px", l);
      name.title = l;
      row.appendChild(name);
      msLayers.forEach((L) => {
        const inp = document.createElement("input");
        inp.type = "text";
        inp.value = L.vals[l] || "";
        inp.style.cssText = cell;
        inp.title = `${L.name} of “${l}”`;
        inp.onchange = () => (L.vals[l] = inp.value.trim());
        row.appendChild(inp);
      });
      box.appendChild(row);
    });
    const missing = msLayers.some((L) => labels.some((l) => !String(L.vals[l] || "").trim()));
    if (missing) box.appendChild(el("div", "color:#d29922;font-size:10px", "Some values are empty; they are saved as empty cells."));
  }

  // One step: the brushed stretches, with their labels, saved as a Raven
  // selection table, the same format as Annotate's export (with Begin File
  // and File Offset), named <recording>_annotations_raven.selections.txt so
  // that table mode matches it to its recording by name or by Begin File.
  // Each label layer adds a column after Annotation.
  async function msSaveAnnotations() {
    if (!msSels.length) return;
    // Begin File carries the full file name, extension included, so the
    // table matches its recording exactly when imported again.
    const file = String(msFileName || msLabel || "recording");
    const base = file.replace(/\.[a-z0-9]{1,5}$/i, "").replace(/[^\w.-]+/g, "_") || "recording";
    const nyq = msRate / 2;
    const f6 = (v) => v.toFixed(6);
    const f2 = (v) => v.toFixed(2);
    const clean = (t) => String(t).replace(/[\t\r\n]+/g, " ");
    const rows = msSels.slice().sort((x, y) => x.t0 - y.t0 || x.t1 - y.t1);
    const cols = layerColumns();
    const txt =
      "Selection\tView\tChannel\tBegin Time (s)\tEnd Time (s)\tLow Freq (Hz)\tHigh Freq (Hz)\tDelta Time (s)\tDelta Freq (Hz)\tBegin File\tFile Offset (s)\tAnnotation" +
      cols.map((c) => "\t" + clean(c)).join("") +
      "\n" +
      rows
        .map((r, i) =>
          [i + 1, "Spectrogram 1", 1, f6(r.t0), f6(r.t1), f2(0), f2(nyq), f6(r.t1 - r.t0), f2(nyq), clean(file), f6(r.t0), clean(r.name)]
            .concat(msLayers.map((L) => clean(L.vals[r.name] || "")))
            .join("\t"),
        )
        .join("\n") +
      "\n";
    await dlFile(base + "_annotations_raven.selections.txt", txt, "text/plain", { exactName: true });
    const msg = `Saved ${rows.length} selection${rows.length === 1 ? "" : "s"} of ${file} as annotations (Raven selection table).`;
    if (typeof log === "function") log(msg);
    const info = $("msPendingInfo");
    if (info) info.textContent = msg;
  }

  function msClearSelections() {
    msBrushColor = {};
    msSels = [];
    msPending = null;
    msUpdateUi();
    msDraw();
  }

  // Window length changed: every spectrum is stale.
  async function msOnWlChange() {
    if (msMode === "tables") return msRecompute();
    if (!msSamples) return;
    await computeFull();
    msSels.forEach((s) => (s.spec = selectionSpectrum(s.t0, s.t1)));
    msDraw();
  }

  // ── Drawing ───────────────────────────────────────────────────────
  function niceTicks(lo, hi, target) {
    const span = hi - lo;
    if (!(span > 0)) return [lo];
    const raw = span / Math.max(1, target);
    const p = Math.pow(10, Math.floor(Math.log10(raw)));
    const f = raw / p;
    const step = (f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10) * p;
    const out = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step)
      out.push(Math.round(v / step) * step);
    return out;
  }

  function fmtTick(v) {
    const a = Math.abs(v);
    if (a >= 100) return v.toFixed(0);
    if (a >= 10) return v.toFixed(1).replace(/\.0$/, "");
    return v.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
  }

  function minmaxBins(i0, i1, nBins) {
    const n = i1 - i0;
    nBins = Math.max(1, Math.min(nBins, n));
    const mins = new Float32Array(nBins);
    const maxs = new Float32Array(nBins);
    for (let b = 0; b < nBins; b++) {
      const s = i0 + Math.floor((b * n) / nBins);
      const e = Math.max(s + 1, i0 + Math.floor(((b + 1) * n) / nBins));
      let mn = msSamples[s],
        mx = msSamples[s];
      for (let i = s + 1; i < e; i++) {
        const v = msSamples[i];
        if (v < mn) mn = v;
        if (v > mx) mx = v;
      }
      mins[b] = mn;
      maxs[b] = mx;
    }
    return { mins, maxs, nBins };
  }

  // The main figure, then the difference figure below it.
  function msDraw() {
    drawMain();
    renderGroups();
    msDrawDiff();
  }

  function drawMain() {
    if (msMode === "tables") return msDrawClasses();
    const wrap = $("msFigure");
    if (!wrap) return;
    wrap.innerHTML = "";
    msSvgEl = null;
    if (!msSamples || !msFull) {
      wrap.innerHTML =
        '<div style="color:#666;font-size:12px;padding:20px">Pick a wave in the list on the left.</div>';
      return;
    }
    const W = Math.max(620, wrap.clientWidth - 8);
    const L = 64,
      R = 22;
    const pw = W - L - R;
    const titleH = 34;
    // Optional label track under the oscillogram, as in the class figure:
    // each selection a bar in its label's colour, with the label written in
    // it; overlapping ones drawn in time order, the later on top.
    const bars = !!$("msOscLegend")?.checked && msSels.length > 0;
    const trackH = bars ? FIG_LANE_H + 4 : 0;
    const oscTop = titleH,
      oscH = 150;
    const axY = oscTop + oscH + trackH; // the time axis
    const legendY = axY + 56;
    const specTop = legendY + 18,
      specH = 340;
    const H = specTop + specH + 52;

    const svg = svgEl("svg", {
      xmlns: NS,
      viewBox: `0 0 ${W} ${H}`,
      width: W,
      height: H,
      style: "background:#fff;display:block",
      "font-family": "Arial,sans-serif",
    });
    svg.appendChild(svgEl("rect", { x: 0, y: 0, width: W, height: H, fill: "#fff" }));

    // Title
    const title = ($("msTitle")?.value || "").trim();
    if (title)
      svg.appendChild(
        mdTitle({ x: L, y: 22, "font-size": 17, fill: "#111", "font-weight": 600 }, title),
      );

    // ── Oscillogram ── (the zoomed time range msBV0..msBV1)
    if (!(msBV1 > msBV0)) {
      msBV0 = 0;
      msBV1 = msDur;
    }
    const v0 = msBV0,
      v1 = msBV1;
    const tX = (t) => L + ((t - v0) / (v1 - v0)) * pw;
    const aY = (a) => oscTop + oscH * (1 - (a + 1.2) / 2.4); // -1.2..1.2, as the Shiny app's y limits
    const si0 = Math.max(0, Math.floor(v0 * msRate));
    const si1 = Math.min(msSamples.length, Math.max(si0 + 1, Math.ceil(v1 * msRate)));
    const bins = minmaxBins(si0, si1, Math.floor(pw));
    const perBin = (si1 - si0) / bins.nBins; // samples per bin
    const envPath = (b0, b1) => {
      let d = "";
      for (let b = b0; b < b1; b++) {
        const x = tX((si0 + (b + 0.5) * perBin) / msRate);
        d += `M${x.toFixed(1)},${aY(scaled(bins.mins[b])).toFixed(1)}L${x.toFixed(1)},${aY(scaled(bins.maxs[b])).toFixed(1)}`;
      }
      return d;
    };
    svg.appendChild(
      svgEl("path", { d: envPath(0, bins.nBins), stroke: "#000", "stroke-width": 1, fill: "none" }),
    );
    msSels.forEach((s) => {
      const b0 = Math.max(0, Math.floor((s.t0 * msRate - si0) / perBin));
      const b1 = Math.min(bins.nBins, Math.ceil((s.t1 * msRate - si0) / perBin));
      if (b1 > b0)
        svg.appendChild(
          svgEl("path", { d: envPath(b0, b1), stroke: s.color, "stroke-width": 1, fill: "none" }),
        );
    });
    // axes
    if (bars) {
      const yb = oscTop + oscH + 3;
      msSels
        .slice()
        .sort((a, b) => a.t0 - b.t0 || a.t1 - b.t1)
        .forEach((s) => {
          if (s.t1 <= v0 || s.t0 >= v1) return;
          const x0 = Math.max(L, tX(s.t0)),
            x1 = Math.min(L + pw, tX(s.t1));
          svg.appendChild(svgEl("rect", { x: x0.toFixed(1), y: yb, width: Math.max(1, x1 - x0).toFixed(1), height: FIG_LANE_H - 2, fill: s.color }));
          if (x1 - x0 > s.name.length * 5.6 + 6)
            svg.appendChild(svgEl("text", { x: (x0 + 3).toFixed(1), y: yb + FIG_LANE_H - 5, "font-size": 9.5, fill: "#fff" }, s.name));
        });
    }
    svg.appendChild(svgEl("line", { x1: L, y1: axY, x2: L + pw, y2: axY, stroke: "#000" }));
    svg.appendChild(svgEl("line", { x1: L, y1: oscTop, x2: L, y2: oscTop + oscH, stroke: "#000" }));
    niceTicks(v0, v1, 8).forEach((t) => {
      const x = tX(t);
      svg.appendChild(svgEl("line", { x1: x, y1: axY, x2: x, y2: axY + 4, stroke: "#000" }));
      svg.appendChild(svgEl("text", { x, y: axY + 16, "text-anchor": "middle", "font-size": 11, fill: "#222" }, fmtTick(t)));
    });
    svg.appendChild(svgEl("text", { x: L + pw / 2, y: axY + 32, "text-anchor": "middle", "font-size": 12, fill: "#222" }, "Time (s)"));
    [-1, 0, 1].forEach((a) => {
      const y = aY(a);
      svg.appendChild(svgEl("line", { x1: L - 4, y1: y, x2: L, y2: y, stroke: "#000" }));
      svg.appendChild(svgEl("text", { x: L - 7, y: y + 4, "text-anchor": "end", "font-size": 11, fill: "#222" }, String(a)));
    });
    const yl = svgEl("text", { x: 14, y: oscTop + oscH / 2, "text-anchor": "middle", "font-size": 12, fill: "#222", transform: `rotate(-90 14 ${oscTop + oscH / 2})` }, "Amplitude");
    svg.appendChild(yl);
    if (msPending && msPending.t1 > v0 && msPending.t0 < v1) {
      const px0 = tX(Math.max(v0, msPending.t0)),
        px1 = tX(Math.min(v1, msPending.t1));
      svg.appendChild(
        svgEl("rect", {
          x: px0,
          y: oscTop,
          width: Math.max(1, px1 - px0),
          height: oscH,
          fill: "rgba(217,153,34,0.18)",
          stroke: "#d29922",
          "stroke-dasharray": "4 3",
          class: "ms-brush",
        }),
      );
    }
    const brushRect = svgEl("rect", {
      x: L,
      y: oscTop,
      width: pw,
      height: oscH,
      fill: "transparent",
      style: "cursor:crosshair",
      class: "ms-ui",
    });
    svg.appendChild(brushRect);

    // ── Spectrum ──
    const [f0, f1] = freqRange(msRate / 2000);
    const groups = brushGroups(); // selections pooled by label
    const gName = (g) => (g.n > 1 ? `${g.name} (n=${g.n})` : g.name);
    const ys = yScale();
    const yLo = ys.lo;
    // Same drawing options as the class spectra: lines or filled areas,
    // and an optional ±1 SD band across each label's selections.
    const showSd = !!$("msSd")?.checked;
    const filled = ($("msClassStyle")?.value || "lines") === "fill";
    let yTop = 1;
    groups.forEach((g) => {
      for (let b = 0; b < g.spec.amp.length; b++) {
        const f = g.spec.freqs[b];
        if (f < f0 || f > f1) continue;
        const v = g.spec.amp[b] + (showSd ? g.spec.sd[b] : 0);
        if (v > yTop) yTop = v;
      }
    });
    const yMax = ys.db ? Math.max(3, ys.T(yTop) + 3) : yTop * 1.05;
    const fX = (f) => L + ((f - f0) / (f1 - f0)) * pw;
    const yPix = (v) => specTop + specH * (1 - (v - yLo) / (yMax - yLo)); // v on the axis scale
    const sY = (a) => yPix(Math.max(yLo, ys.T(a)));

    const area = (spec, color, alpha) => {
      let d = "";
      let first = true;
      for (let b = 0; b < spec.freqs.length; b++) {
        const f = spec.freqs[b];
        if (f < f0 || f > f1) continue;
        d += (first ? "M" : "L") + fX(f).toFixed(1) + "," + sY(spec.amp[b]).toFixed(1);
        first = false;
      }
      return d;
    };
    const alpha = Math.max(0.05, Math.min(1, num("msAlpha", 0.9)));
    // Optional grid, behind the traces: vertical at the frequency ticks,
    // horizontal at the amplitude ticks.
    const GRm = gridRead("msGrid");
    if (GRm && GRm.on) {
      const dash = GRm.dash.map((v) => v * Math.max(1, GRm.width)).join(" ");
      const gl = (x1, y1, x2, y2) =>
        svg.appendChild(
          svgEl("line", {
            x1, y1, x2, y2,
            stroke: GRm.color || "#bbbbbb",
            "stroke-width": GRm.width,
            "stroke-dasharray": dash,
          }),
        );
      niceTicks(f0, f1, 10).forEach((f) => gl(fX(f), specTop, fX(f), specTop + specH));
      niceTicks(yLo, yMax, 5).forEach((a) => gl(L, yPix(a), L + pw, yPix(a)));
    }
    // Each label drawn whole (band or fill, then its line) before the next.
    const ptsOf = (freqs, val) => {
      const out = [];
      for (let b = 0; b < freqs.length; b++) {
        const f = freqs[b];
        if (f < f0 || f > f1) continue;
        out.push(fX(f).toFixed(1) + "," + sY(val(b)).toFixed(1));
      }
      return out;
    };
    groups.forEach((s) => {
      const line = area(s.spec);
      if (!line) return;
      const fr = s.spec.freqs;
      if (showSd && s.n > 1) {
        const up = ptsOf(fr, (b) => s.spec.amp[b] + s.spec.sd[b]);
        const dn = ptsOf(fr, (b) => Math.max(0, s.spec.amp[b] - s.spec.sd[b])).reverse();
        svg.appendChild(svgEl("path", { d: "M" + up.join("L") + "L" + dn.join("L") + "Z", fill: s.color, "fill-opacity": alpha * 0.4, stroke: "none" }));
      } else if (filled) {
        const x1 = fX(Math.min(f1, fr[fr.length - 1]));
        const xs = fX(Math.max(f0, fr[0]));
        svg.appendChild(
          svgEl("path", {
            d: line + `L${x1.toFixed(1)},${yPix(yLo).toFixed(1)}L${xs.toFixed(1)},${yPix(yLo).toFixed(1)}Z`,
            fill: s.color,
            "fill-opacity": alpha,
            stroke: "none",
          }),
        );
      }
      svg.appendChild(svgEl("path", { d: line, fill: "none", stroke: s.color, "stroke-width": filled ? 1 : 1.4, "stroke-opacity": filled ? 1 : Math.max(0.5, alpha) }));
    });
    svg.appendChild(
      svgEl("path", { d: area(msFull), fill: "none", stroke: "#000", "stroke-width": 1.5 }),
    );
    // axes
    svg.appendChild(svgEl("line", { x1: L, y1: specTop + specH, x2: L + pw, y2: specTop + specH, stroke: "#000" }));
    svg.appendChild(svgEl("line", { x1: L, y1: specTop, x2: L, y2: specTop + specH, stroke: "#000" }));
    niceTicks(f0, f1, 10).forEach((f) => {
      const x = fX(f);
      svg.appendChild(svgEl("line", { x1: x, y1: specTop + specH, x2: x, y2: specTop + specH + 5, stroke: "#000" }));
      svg.appendChild(svgEl("text", { x, y: specTop + specH + 18, "text-anchor": "middle", "font-size": 11, fill: "#222" }, fmtTick(f)));
    });
    svg.appendChild(svgEl("text", { x: L + pw / 2, y: specTop + specH + 40, "text-anchor": "middle", "font-size": 12, fill: "#222" }, "Frequency (kHz)"));
    niceTicks(yLo, yMax, 5).forEach((a) => {
      const y = yPix(a);
      svg.appendChild(svgEl("line", { x1: L - 4, y1: y, x2: L, y2: y, stroke: "#000" }));
      svg.appendChild(svgEl("text", { x: L - 7, y: y + 4, "text-anchor": "end", "font-size": 11, fill: "#222" }, fmtTick(a)));
    });
    svg.appendChild(svgEl("text", { x: 14, y: specTop + specH / 2, "text-anchor": "middle", "font-size": 12, fill: "#222", transform: `rotate(-90 14 ${specTop + specH / 2})` }, ys.label));

    // Legend (right-aligned, above the spectrum): Mean, then each label
    const items = [{ name: "Mean", color: "#000", line: true }].concat(
      groups.map((g) => ({ name: gName(g), color: g.color })),
    );
    let lx = L + pw;
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      const w = 36 + it.name.length * 6.4;
      lx -= w;
      if (it.line || !(filled || showSd))
        svg.appendChild(svgEl("line", { x1: lx, y1: legendY, x2: lx + 14, y2: legendY, stroke: it.color, "stroke-width": it.line ? 2 : 2.5 }));
      else
        svg.appendChild(svgEl("rect", { x: lx, y: legendY - 5, width: 14, height: 10, fill: it.color, "fill-opacity": showSd ? alpha * 0.4 : alpha, stroke: it.color }));
      svg.appendChild(svgEl("text", { x: lx + 19, y: legendY + 4, "font-size": 11, fill: "#222" }, it.name));
    }

    const hoverRect = svgEl("rect", {
      x: L,
      y: specTop,
      width: pw,
      height: specH,
      fill: "transparent",
      class: "ms-ui",
    });
    svg.appendChild(hoverRect);

    wrap.appendChild(svg);
    labelChips(wrap, svg, { L, pw, oscTop, tX, v0, v1 });
    msSvgEl = svg;
    msGeo = {
      L, pw, oscTop, oscH, specTop, specH, f0, f1, yMax, fX, sY, tX, T: ys.T,
      traces: [{ name: "Mean", color: "#000", spec: msFull }].concat(
        groups.map((g) => ({ name: gName(g), color: g.color, spec: g.spec })),
      ),
    };

    attachBrush(svg, brushRect);
    attachHover(svg, hoverRect);
  }

  // Floating buttons over the oscillogram, one per label already used: a
  // click adds the brushed stretch with that label, so a repeated label is
  // never typed again. Next to the brushed stretch while one is pending,
  // otherwise at the left, dimmed. "+ New" goes to the custom name box.
  // HTML over the SVG, so never part of an export.
  function labelChips(wrap, svg, g) {
    const names = [];
    msSels.forEach((s) => !names.includes(s.name) && names.push(s.name));
    if (!names.length) return;
    wrap.style.position = "relative";
    const k = svg.getBoundingClientRect().width / (svg.viewBox.baseVal.width || 1) || 1; // CSS px per SVG unit
    const on = !!msPending;
    let x = g.L + 4;
    if (on) x = Math.max(g.L, Math.min(g.tX(Math.max(g.v0, msPending.t0)), g.L + g.pw - 40));
    const bar = el(
      "div",
      `position:absolute;left:${x * k}px;top:${(g.oscTop + 2) * k}px;max-width:${Math.max(160, (g.L + g.pw - x) * k)}px;` +
        "display:flex;flex-wrap:wrap;gap:3px;z-index:2;pointer-events:auto" +
        (on ? "" : ";opacity:0.45"),
    );
    bar.title = on ? "Add the brushed stretch with this label" : "Brush a stretch first, then click its label";
    const chip = (text, color, onclick, title) => {
      const b = document.createElement("button");
      b.textContent = text;
      b.title = title;
      b.style.cssText =
        "font-size:11px;line-height:14px;padding:1px 7px;border-radius:10px;cursor:pointer;" +
        `border:1px solid ${color};background:rgba(255,255,255,0.92);color:#111;box-shadow:0 1px 2px rgba(0,0,0,0.25)`;
      const dot = document.createElement("span");
      dot.style.cssText = `display:inline-block;width:8px;height:8px;border-radius:50%;background:${color};margin-right:4px;vertical-align:-1px`;
      b.prepend(dot);
      b.onpointerdown = (ev) => ev.stopPropagation(); // not a brush start
      b.onclick = (ev) => {
        ev.stopPropagation();
        onclick();
      };
      return b;
    };
    names.forEach((n) =>
      bar.appendChild(chip(n, brushColorOf(n), () => on && msAddSelection(n), on ? `Add ${msPending.t0.toFixed(3)}–${msPending.t1.toFixed(3)} s as “${n}”` : "Brush a stretch first")),
    );
    bar.appendChild(
      chip("+ New", "#888", () => {
        const sel = $("msSelName");
        if (sel) sel.value = "Custom...";
        msOnNameChoice();
        const c = $("msSelNameCustom");
        if (c) {
          c.value = "";
          c.focus();
        }
      }, "Type a new label in the Selections panel"),
    );
    wrap.appendChild(bar);
  }

  function clientToSvgX(svg, clientX) {
    const r = svg.getBoundingClientRect();
    const vb = svg.viewBox.baseVal;
    return ((clientX - r.left) / r.width) * vb.width;
  }

  function attachBrush(svg, rect) {
    rect.addEventListener("pointerdown", (ev) => {
      const g = msGeo;
      const startX = clientToSvgX(svg, ev.clientX);
      if (ev.altKey || ev.button === 1) return panDrag(svg, ev);
      if (ev.button !== 0) return;
      const v0 = msBV0,
        v1 = msBV1;
      const toT = (x) => Math.max(v0, Math.min(v1, v0 + ((x - g.L) / g.pw) * (v1 - v0)));
      let moved = false;
      const live = svgEl("rect", {
        y: g.oscTop,
        height: g.oscH,
        fill: "rgba(217,153,34,0.18)",
        stroke: "#d29922",
        class: "ms-ui",
      });
      const onMove = (e2) => {
        const x = clientToSvgX(svg, e2.clientX);
        if (!moved && Math.abs(x - startX) > 3) {
          moved = true;
          svg.appendChild(live);
        }
        if (!moved) return;
        live.setAttribute("x", Math.min(startX, x));
        live.setAttribute("width", Math.abs(x - startX));
      };
      const onUp = (e2) => {
        document.removeEventListener("pointermove", onMove);
        document.removeEventListener("pointerup", onUp);
        live.remove();
        if (moved) {
          const a = toT(startX),
            b = toT(clientToSvgX(svg, e2.clientX));
          msPending = { t0: Math.min(a, b), t1: Math.max(a, b) };
        } else {
          msPending = null; // a plain click clears the brush
          // Two plain clicks in quick succession: show the whole wave. (A
          // dblclick listener would not fire: the first click redraws.)
          const now = performance.now();
          if (now - msLastClick < 400) {
            msBV0 = 0;
            msBV1 = msDur;
          }
          msLastClick = now;
        }
        msUpdateUi();
        msDraw();
      };
      document.addEventListener("pointermove", onMove);
      document.addEventListener("pointerup", onUp);
      ev.preventDefault();
    });
    // Wheel zooms in time around the pointer; Shift+wheel (or a sideways
    // swipe) pans. Double-click shows the whole wave.
    rect.addEventListener(
      "wheel",
      (ev) => {
        ev.preventDefault();
        const g = msGeo;
        const span = msBV1 - msBV0;
        if (ev.shiftKey || Math.abs(ev.deltaX) > Math.abs(ev.deltaY)) {
          const d = (ev.shiftKey ? ev.deltaY : ev.deltaX) || ev.deltaY;
          const k = (d > 0 ? 0.15 : -0.15) * span;
          msBrushSetView(msBV0 + k, msBV1 + k);
          msDraw();
        } else {
          const x = clientToSvgX(svg, ev.clientX);
          msBrushZoom(ev.deltaY > 0 ? 1.25 : 0.8, msBV0 + ((x - g.L) / g.pw) * span);
        }
      },
      { passive: false },
    );
  }

  // Alt-drag or middle-drag on the oscillogram: pan in time.
  function panDrag(svg, ev) {
    const g = msGeo;
    const startX = clientToSvgX(svg, ev.clientX);
    const a0 = msBV0,
      a1 = msBV1;
    const onMove = (e2) => {
      const dt = ((clientToSvgX(svg, e2.clientX) - startX) / g.pw) * (a1 - a0);
      msBrushSetView(a0 - dt, a1 - dt);
      msDraw();
    };
    const onUp = () => {
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onUp);
    };
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onUp);
    ev.preventDefault();
  }

  // ── Time zoom of the brush-mode oscillogram ──
  function msBrushSetView(a, b) {
    if (!msSamples) return;
    const span = Math.max(Math.min(msDur, 64 / msRate), Math.min(msDur, b - a));
    a = Math.max(0, Math.min(a, msDur - span));
    msBV0 = a;
    msBV1 = a + span;
  }

  // k < 1 zooms in, around the centre (or around time `at`).
  function msBrushZoom(k, at) {
    if (!msSamples) return;
    const c = at != null ? at : (msBV0 + msBV1) / 2;
    msBrushSetView(c - (c - msBV0) * k, c + (msBV1 - c) * k);
    msDraw();
  }

  function msBrushZoomFit() {
    if (!msSamples) return;
    msBV0 = 0;
    msBV1 = msDur;
    msDraw();
  }

  // The brushed stretch (or the last selection) with a quarter of its
  // length on either side.
  function msBrushZoomToSel() {
    const s = msPending || msSels[msSels.length - 1];
    if (!msSamples || !s) return;
    const pad = (s.t1 - s.t0) * 0.25;
    msBrushSetView(s.t0 - pad, s.t1 + pad);
    msDraw();
  }

  // Hover: a vertical guide and the value of every trace at that frequency,
  // like plotly's hovermode "x" in the Shiny app.
  function attachHover(svg, rect) {
    let g = null;
    const clear = () => {
      if (g) g.remove();
      g = null;
    };
    rect.addEventListener("pointerleave", clear);
    rect.addEventListener("pointermove", (ev) => {
      const geo = msGeo;
      const x = clientToSvgX(svg, ev.clientX);
      const f = geo.f0 + ((x - geo.L) / geo.pw) * (geo.f1 - geo.f0);
      const binOf = (spec) => {
        const df = spec.freqs[1] - spec.freqs[0];
        return Math.max(0, Math.min(spec.freqs.length - 1, Math.round(f / df)));
      };
      const rows = geo.traces.map((t) => {
        const v = t.spec.amp[binOf(t.spec)];
        return { name: t.name, color: t.color, v: geo.T && isFinite(v) ? geo.T(v) : v };
      });
      clear();
      g = svgEl("g", { class: "ms-ui", "pointer-events": "none" });
      g.appendChild(svgEl("line", { x1: x, y1: geo.specTop, x2: x, y2: geo.specTop + geo.specH, stroke: "#888", "stroke-dasharray": "3 3" }));
      const bw = Math.max(128, 60 + Math.max(...rows.map((r) => r.name.length)) * 6.2),
        bh = 18 + rows.length * 14;
      let bx = x + 10;
      if (bx + bw > geo.L + geo.pw) bx = x - 10 - bw;
      const by = geo.specTop + 8;
      g.appendChild(svgEl("rect", { x: bx, y: by, width: bw, height: bh, fill: "#fff", stroke: "#999", rx: 3 }));
      g.appendChild(svgEl("text", { x: bx + 6, y: by + 13, "font-size": 11, fill: "#222", "font-weight": 600 }, f.toFixed(2) + " kHz"));
      rows.forEach((r, i) => {
        g.appendChild(svgEl("rect", { x: bx + 6, y: by + 20 + i * 14, width: 8, height: 8, fill: r.color }));
        g.appendChild(svgEl("text", { x: bx + 18, y: by + 28 + i * 14, "font-size": 11, fill: "#222" }, `${r.name}: ${isFinite(r.v) ? r.v.toFixed(2) : "–"}`));
      });
      svg.appendChild(g);
    });
  }

  // ═══════════════════════════════════════════════════════════════════
  // TABLE MODE — one mean spectrum per label class
  // One or more selection tables (Raven .txt, CSV/TSV or .xlsx sheets with begin/end
  // columns), from the same or from different recordings. Every row is tied
  // to a loaded recording: by its Begin File column when the table has one
  // (Raven tables spanning several files; File Offset (s) then gives the time
  // inside that file), otherwise by the table's file name, which the user
  // can override. Each row takes its label from a chosen column, and labels
  // can be edited per row or for picked rows at once.
  //
  // A class's spectrum: every selection's PSD is put on a common frequency
  // grid by linear interpolation (recordings may differ in sampling rate),
  // normalised to unit area or to a peak of 1 over the frequency range shown
  // (up to the lowest Nyquist frequency among them), so a loud recording
  // does not outweigh a quiet one, and averaged bin by bin: over recordings
  // (each the mean of its selections) or over selections. All classes are
  // then divided by the highest class mean in the range. Above a
  // recording's Nyquist frequency its selections do not contribute, so the
  // per-bin count is exported with the CSV. The SD is the sample SD across
  // the units, scaled by the same factor as the mean.
  // ═══════════════════════════════════════════════════════════════════
  function libList() {
    return typeof audioLibrary !== "undefined" ? audioLibrary : [];
  }

  // A file name without its extension. Only a real extension is removed
  // (a dot and 1–5 letters or digits at the end): names such as
  // "Ch. intermedius Khabarovsky Krai" or "rec_1.5hpf_cut" keep their dots.
  const stemOf = (name) => String(name || "").trim().replace(/\.[a-z0-9]{1,5}$/i, "").trim().toLowerCase();
  // Letters and digits only, for matching names that differ in spaces,
  // dots or underscores ("Ch. intermedius" = "Ch_intermedius").
  const normName = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  const fileBase = (p) => String(p || "").split(/[\\/]/).pop().trim();

  // "rec.Table.1.selections.txt" or "rec_annotations_raven.selections.txt" → "rec"
  function tableStem(name) {
    return name
      .replace(/\.(txt|csv|tsv|xlsx)$/i, "")
      .replace(/\.selections$/i, "")
      .replace(/\.Table\.\d+$/i, "")
      .replace(/_annotations(_raven)?$/i, "");
  }

  function matchEntry(stem) {
    const s = String(stem || "").toLowerCase();
    if (!s) return null;
    const lib = libList();
    const exact = lib.find((x) => stemOf(x.name) === s);
    if (exact) return exact;
    // The same name apart from spaces and punctuation.
    const n = normName(s);
    if (n.length < 4) return null;
    const same = lib.filter((x) => normName(stemOf(x.name)) === n);
    if (same.length === 1) return same[0];
    if (same.length > 1) return null;
    // A prefix either way (a recording saved as "rec_1hpf" for table
    // "rec"), at least 4 characters, and only when exactly one recording
    // fits: with two candidates the table is left for the user to assign,
    // rather than guessed.
    const fits = lib.filter((x) => {
      const xn = normName(stemOf(x.name));
      return xn.length >= 4 && (n.startsWith(xn) || xn.startsWith(n));
    });
    return fits.length === 1 ? fits[0] : null;
  }

  const tableOf = (id) => msTables.find((t) => t.id === id);

  // Rows of the tables in use. A table switched off (its "Use" box) is out
  // of everything — spectra, classes, the list and the viewer — while its
  // rows keep their own include/label state for when it is switched back on.
  const tableUsed = (t) => !!t && t.on !== false;
  const rowLive = (r) => tableUsed(tableOf(r.tableId));
  const liveRows = () => msRows.filter(rowLive);

  // A table whose selections each enclose two or more selections of another
  // table is a grouping level of that table (motifs over syllables, echemes
  // over pulses...). Returns { of: table, per: mean count } or null.
  function groupingOf(t) {
    const mine = msRows.filter((r) => r.tableId === t.id).map((r) => ({ r, e: rowEntry(r) }));
    if (!mine.length) return null;
    let best = null;
    msTables.forEach((u) => {
      if (u.id === t.id) return;
      const theirs = msRows.filter((r) => r.tableId === u.id).map((r) => ({ r, e: rowEntry(r) }));
      if (!theirs.length) return;
      let groups = 0,
        held = 0;
      mine.forEach(({ r, e }) => {
        if (!e) return;
        const k = theirs.filter((o) => o.e === e && o.r.t0 >= r.t0 - 0.001 && o.r.t1 <= r.t1 + 0.001 && o.r.t1 - o.r.t0 < r.t1 - r.t0 - 0.001).length;
        if (k >= 2) {
          groups++;
          held += k;
        }
      });
      if (groups >= Math.max(1, mine.length * 0.5) && (!best || groups > best.groups))
        best = { of: u, groups, per: held / groups };
    });
    return best;
  }

  function tableEntry(t) {
    const lib = libList();
    if (t.libId != null) return lib.find((x) => x.id === t.libId) || null;
    return matchEntry(t.stem) || (lib.length === 1 ? lib[0] : null);
  }

  // A recording chosen on the table card overrides everything, Begin File
  // included; otherwise Begin File, then the table's file name.
  function rowEntry(r) {
    const t = tableOf(r.tableId);
    if (t && t.libId != null) return libList().find((x) => x.id === t.libId) || null;
    if (r.file) return matchEntry(stemOf(r.file));
    return t ? tableEntry(t) : null;
  }

  // Why a row cannot be used, or "" when it can.
  function rowProblem(r, entry) {
    if (!entry)
      return r.file
        ? `No loaded recording matches "${r.file}"`
        : "No loaded recording is chosen for this table";
    if (r.t0 >= entry.dur) return `Starts after the end of ${entry.name} (${entry.dur.toFixed(2)} s)`;
    return "";
  }

  const labelOf = (r) => (r.label || "").trim() || UNLABELLED;

  function colorOf(label) {
    if (!msClassColor[label])
      msClassColor[label] = PALETTE[Object.keys(msClassColor).length % PALETTE.length];
    return msClassColor[label];
  }

  // Classes in order of first appearance, or in the order set with the
  // arrows of the Groups panel (msClassRank); classes not ranked yet follow.
  let msClassRank = [];
  function classOrder() {
    const seen = [];
    const has = new Set();
    liveRows().forEach((r) => {
      const l = labelOf(r);
      if (!has.has(l)) {
        has.add(l);
        seen.push(l);
      }
    });
    if (!msClassRank.length) return seen;
    const rk = (l) => {
      const i = msClassRank.indexOf(l);
      return i < 0 ? Infinity : i;
    };
    return seen.map((l, i) => [l, i]).sort((a, b) => rk(a[0]) - rk(b[0]) || a[1] - b[1]).map((x) => x[0]);
  }

  // ── Parsing ──
  function splitLine(line, sep) {
    const out = [];
    let cur = "";
    let q = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (q) {
        if (c === '"') {
          if (line[i + 1] === '"') {
            cur += '"';
            i++;
          } else q = false;
        } else cur += c;
      } else if (c === '"' && !cur.trim()) q = true;
      else if (c === sep) {
        out.push(cur.trim());
        cur = "";
      } else cur += c;
    }
    out.push(cur.trim());
    return out;
  }

  const TIME_COLS = {
    begin: ["begin time (s)", "begin time", "begin_s", "begin", "start", "start_s", "start (s)", "start time", "start_time", "start time (s)"],
    end: ["end time (s)", "end time", "end_s", "end", "end (s)", "end_time", "stop", "stop (s)"],
    file: ["begin file", "file", "filename", "file name", "sound file", "begin path", "path", "recording"],
    offset: ["file offset (s)", "file offset", "file_offset", "offset (s)"],
    lo: ["low freq (hz)", "low freq", "low_hz", "flo", "low frequency (hz)"],
    hi: ["high freq (hz)", "high freq", "high_hz", "fhi", "high frequency (hz)"],
    sel: ["selection"],
  };

  // A text table (Raven .txt, CSV, TSV, semicolon CSV).
  function parseTable(txt) {
    const lines = txt.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim());
    if (lines.length < 2) return { error: "no rows" };
    const h0 = lines[0];
    const sep = h0.includes("\t")
      ? "\t"
      : (h0.match(/;/g) || []).length > (h0.match(/,/g) || []).length
        ? ";"
        : ",";
    return parseGrid(splitLine(h0, sep), lines.slice(1).map((l) => splitLine(l, sep)));
  }

  // One sheet of an .xlsx, as _readXlsx gives it: an array of row objects
  // keyed by the header row.
  function parseSheet(objs) {
    if (!objs || !objs.length) return { error: "empty sheet" };
    const headers = [];
    const seen = new Set();
    objs.forEach((o) =>
      Object.keys(o).forEach((k) => {
        if (!seen.has(k)) {
          seen.add(k);
          headers.push(k);
        }
      }),
    );
    return parseGrid(
      headers,
      objs.map((o) => headers.map((h) => (o[h] == null ? "" : String(o[h]).trim()))),
    );
  }

  // Begin/end columns not in TIME_COLS: Desk's own exports name them by the
  // structure ("pulse_start", "motif_end", "train_start_s").
  const BEGIN_RX = /^(.*[_ ])?(start|begin|onset)(_s|_time| \(s\))?$/;
  const END_RX = /^(.*[_ ])?(end|stop|offset)(_s|_time| \(s\))?$/;

  function parseGrid(headers, lines) {
    const hdr = headers.map((h) => String(h).trim().toLowerCase());
    const col = (names) => hdr.findIndex((h) => names.includes(h));
    let bi = col(TIME_COLS.begin);
    let ei = col(TIME_COLS.end);
    if (bi < 0) bi = hdr.findIndex((h) => BEGIN_RX.test(h) && !/file/.test(h));
    if (bi >= 0 && ei < 0) {
      // the end column that goes with this begin column, if there is one
      ei = hdr.indexOf(hdr[bi].replace(/(start|begin|onset)/, "end"));
      if (ei < 0) ei = hdr.findIndex((h) => END_RX.test(h) && !/file/.test(h));
    }
    if (bi < 0 || ei < 0)
      return { error: `no begin/end time columns (found: ${headers.join(", ")})` };
    const fi = col(TIME_COLS.file);
    const oi = col(TIME_COLS.offset);
    const li = col(TIME_COLS.lo);
    const hi = col(TIME_COLS.hi);
    const si = col(TIME_COLS.sel);
    const rows = [];
    const seen = new Set();
    let bad = 0;
    let dupes = 0;
    for (let k = 0; k < lines.length; k++) {
      const c = lines[k];
      const b = parseFloat(c[bi]);
      const e = parseFloat(c[ei]);
      if (!(isFinite(b) && isFinite(e) && e > b)) {
        bad++;
        continue;
      }
      const file = fi >= 0 ? fileBase(c[fi]) : "";
      let t0 = b,
        t1 = e;
      if (file && oi >= 0) {
        const off = parseFloat(c[oi]);
        if (isFinite(off)) {
          t0 = off;
          t1 = off + (e - b);
        }
      }
      // Raven writes each selection once per view (Waveform 1, Spectrogram 1):
      // keep the first.
      const key = si >= 0 && c[si] ? `${file}|#${c[si]}` : `${file}|${t0.toFixed(6)}|${t1.toFixed(6)}`;
      if (seen.has(key)) {
        dupes++;
        continue;
      }
      seen.add(key);
      const raw = {};
      hdr.forEach((h, i) => (raw[h] = c[i] != null ? c[i] : ""));
      const lo = li >= 0 ? parseFloat(c[li]) : NaN;
      const hiF = hi >= 0 ? parseFloat(c[hi]) : NaN;
      rows.push({ t0, t1, file, lo: isFinite(lo) ? lo : null, hi: isFinite(hiF) ? hiF : null, raw });
    }
    if (!rows.length) return { error: "no valid selections (begin < end)" };
    const cols = {};
    const skip = new Set([bi, ei, oi]);
    headers.forEach((h, i) => {
      if (!skip.has(i) && !/^delta /i.test(h) && h) cols[hdr[i]] = h;
    });
    return { rows, cols, hasFile: fi >= 0, bad, dupes };
  }

  const LABEL_PREF = ["annotation", "label", "class", "type", "sound type", "call type", "species", "scientific_name", "tags", "tag"];

  function allCols() {
    const out = {};
    msTables.forEach((t) => Object.assign(out, t.cols));
    return out;
  }

  function rawLabel(r) {
    return msLabelColKey ? (r.raw[msLabelColKey] || "").trim() : "";
  }

  function renderLabelColSelect() {
    const sel = $("msLabelCol");
    if (!sel) return;
    const cols = allCols();
    sel.innerHTML = "";
    const none = document.createElement("option");
    none.value = "";
    none.textContent = "(none)";
    sel.appendChild(none);
    Object.keys(cols).forEach((k) => {
      const o = document.createElement("option");
      o.value = k;
      o.textContent = cols[k];
      sel.appendChild(o);
    });
    sel.value = msLabelColKey || "";
    renderUnitsSelect();
  }

  async function msImportTables(input) {
    const files = Array.from(input.files || []);
    input.value = "";
    if (!files.length) return;
    const problems = [];
    const added = [];
    // Every readable table, a text file or one sheet of a workbook:
    // { name, stemFrom, res }.
    const found = [];
    for (const f of files) {
      if (/\.xlsx$/i.test(f.name)) {
        let wb;
        try {
          if (typeof _readXlsx !== "function") throw new Error("the Excel reader is not available");
          wb = await _readXlsx(new Uint8Array(await f.arrayBuffer()));
        } catch (e) {
          problems.push(`${f.name}: ${e.message}`);
          continue;
        }
        const sheets = Object.keys(wb || {})
          .map((sh) => ({ sh, res: parseSheet(wb[sh]) }))
          .filter((x) => !x.res.error);
        if (!sheets.length) {
          problems.push(`${f.name}: no sheet has begin and end time columns`);
          continue;
        }
        sheets.forEach((x) =>
          found.push({ name: sheets.length > 1 ? `${f.name} › ${x.sh}` : f.name, stemFrom: f.name, res: x.res }),
        );
        continue;
      }
      let res;
      try {
        res = parseTable(await f.text());
      } catch (e) {
        res = { error: e.message };
      }
      if (res.error) problems.push(`${f.name}: ${res.error}`);
      else found.push({ name: f.name, stemFrom: f.name, res });
    }
    for (const { name, stemFrom, res } of found) {
      const t = {
        id: msNextTableId++,
        name,
        stem: tableStem(stemFrom),
        cols: res.cols,
        hasFile: res.hasFile,
        libId: null,
        on: true,
        skipped: res.bad,
        dupes: res.dupes,
      };
      msTables.push(t);
      res.rows.forEach((r) => {
        const row = { ...r, id: msNextRowId++, tableId: t.id, label: "", edited: false, on: true, spec: null, specKey: "" };
        msRows.push(row);
        added.push(row);
      });
    }
    // The label column: keep the one in use if the new tables have it too,
    // otherwise pick the most label-like column present.
    const cols = allCols();
    if (msLabelColKey == null || (msLabelColKey && !(msLabelColKey in cols))) {
      msLabelColKey =
        LABEL_PREF.find((k) => k in cols) ||
        Object.keys(cols).find((k) => /(^|[_ ])(annotation|label|class|type)$/.test(k)) ||
        "";
      msRows.forEach((r) => {
        if (!r.edited) r.label = rawLabel(r);
      });
    } else added.forEach((r) => (r.label = rawLabel(r)));
    renderLabelColSelect();
    if (problems.length) alert("Some tables could not be read:\n\n" + problems.join("\n"));
    await msRecompute();
  }

  function msOnLabelColChange() {
    const key = $("msLabelCol").value;
    if (msRows.some((r) => r.edited) && !confirm("Changing the label column replaces the labels edited by hand. Continue?")) {
      $("msLabelCol").value = msLabelColKey || "";
      return;
    }
    msLabelColKey = key;
    msRows.forEach((r) => {
      r.label = rawLabel(r);
      r.edited = false;
      r.assist = null;
    });
    msRecompute();
  }

  function msUseTable(id, on) {
    const t = tableOf(id);
    if (!t) return;
    t.on = on;
    if (!on)
      msRows.forEach((r) => {
        if (r.tableId === id) msPicked.delete(r.id);
      });
    if (msFocusId != null && !rowLive(msRows.find((r) => r.id === msFocusId) || {})) msFocusId = null;
    msRecompute();
  }

  function msRemoveTable(id) {
    msTables = msTables.filter((t) => t.id !== id);
    msRows = msRows.filter((r) => {
      if (r.tableId !== id) return true;
      msPicked.delete(r.id);
      return false;
    });
    if (!msTables.length) msLabelColKey = null;
    renderLabelColSelect();
    msRecompute();
  }

  function msClearTables() {
    msTables = [];
    msRows = [];
    msPicked.clear();
    msLastPicked = null;
    msFocusId = null;
    msLabelColKey = null;
    msClassColor = {};
    msClassOff.clear();
    msClassSpecs = [];
    msPlotSpecs = [];
    renderLabelColSelect();
    msRecompute();
  }

  // ── Computing the class spectra ──
  function rowSpec(r, entry, w) {
    const key = `${entry.id}|${entry.samples.length}|${avgMode()}|${w}`;
    if (r.specKey === key) return r.spec;
    const i0 = Math.max(0, Math.floor(r.t0 * entry.rate));
    const i1 = Math.min(entry.samples.length, Math.ceil(r.t1 * entry.rate));
    r.spec = i1 - i0 >= 2 ? psdOf(entry.samples, entry.rate, i0, i1, w, avgMode()) : null;
    r.specKey = key;
    return r.spec;
  }

  // Every included selection's PSD on the common grid (msGridF, kHz; the
  // finest bin spacing among the recordings), NaN above its recording's
  // Nyquist frequency. Normalising and pooling happen at draw time
  // (classStats), as they depend on the frequency range shown.
  let msGridF = null;
  let msUnits = []; // { label, rec, g, nyq, k }

  function computeClasses() {
    const w = wl();
    const used = []; // { label, rec, sp }
    liveRows().forEach((r) => {
      if (!r.on) return;
      const label = labelOf(r);
      if (msClassOff.has(label)) return;
      const e = rowEntry(r);
      if (rowProblem(r, e)) return;
      const sp = rowSpec(r, e, w);
      if (sp) used.push({ label, rec: e.id, row: r, sp });
    });
    msClassSpecs = [];
    msPlotSpecs = [];
    msUnits = [];
    msGridF = null;
    if (!used.length) return;
    let df = Infinity,
      fTop = 0;
    used.forEach((u) => {
      df = Math.min(df, u.sp.dfHz / 1000);
      fTop = Math.max(fTop, u.sp.nyq);
    });
    const nb = Math.floor(fTop / df + 1e-9) + 1;
    const freqs = new Float64Array(nb);
    for (let b = 0; b < nb; b++) freqs[b] = b * df;
    used.forEach((u) => {
      const a = u.sp.psd;
      const udf = u.sp.dfHz / 1000;
      const last = a.length - 1;
      const g = new Float64Array(nb).fill(NaN);
      for (let b = 0; b < nb; b++) {
        const x = freqs[b] / udf;
        if (x > last + 1e-9) break;
        const i = Math.min(last, Math.floor(x));
        const fr = x - i;
        g[b] = i < last ? a[i] * (1 - fr) + a[i + 1] * fr : a[i];
      }
      msUnits.push({ label: u.label, rec: u.rec, row: u.row, g, nyq: u.sp.nyq, k: 1 });
    });
    msGridF = freqs;
    classStats();
  }

  function normMode() {
    return $("msNorm")?.value === "peak" ? "peak" : "area";
  }
  // What the class spectra and the difference average over: each unit's
  // selections are averaged first, then the units. A unit is a recording,
  // the value of a chosen table column (e.g. a specimen ID, so that two
  // recordings of one animal count once; rows with that cell empty fall
  // back to their recording), or, without a key, each selection.
  function unitsValue() {
    if (msMode !== "tables") return "sel";
    const v = $("msUnits")?.value || "rec";
    if (v.startsWith("col:") && !(v.slice(4) in allCols())) return "rec";
    return v;
  }
  function unitKeyFn() {
    const v = unitsValue();
    if (v === "sel") return null;
    if (v.startsWith("col:")) {
      const k = v.slice(4);
      return (u) => {
        const x = String((u.row && u.row.raw && u.row.raw[k]) ?? "").trim();
        return x ? "c:" + x : "r:" + u.rec;
      };
    }
    return (u) => "r:" + u.rec;
  }
  // The legend's word for a unit; "" for selections.
  function unitWord() {
    const v = unitsValue();
    if (v === "sel") return "";
    if (v.startsWith("col:")) return allCols()[v.slice(4)] || "units";
    return "rec";
  }
  function renderUnitsSelect() {
    const sel = $("msUnits");
    if (!sel) return;
    const cur = unitsValue();
    const cols = allCols();
    sel.innerHTML = "";
    const add = (value, text) => {
      const o = document.createElement("option");
      o.value = value;
      o.textContent = text;
      sel.appendChild(o);
    };
    add("rec", "Recordings");
    add("sel", "Selections");
    Object.keys(cols).forEach((k) => add("col:" + k, "Column: " + cols[k]));
    sel.value = cur;
  }

  // The frequency range shown, clamped to [0, fNyq] (kHz).
  function freqRange(fNyq) {
    let f0 = num("msFMin", 0);
    let f1 = num("msFMax", fNyq);
    f0 = Math.max(0, Math.min(f0, fNyq));
    f1 = Math.max(f0 + 0.01, Math.min(f1, fNyq));
    return [f0, f1];
  }

  // Scale every unit's PSD (u.k) to unit area, or to a peak of 1, over the
  // band shown that all of them cover: [f0, min(f1, lowest Nyquist)]. Only
  // spectral shape is left; recording level, distance and gain drop out.
  // Restricting the band keeps e.g. low-frequency wind noise, or energy one
  // recording cannot capture, from deciding the scaling. Returns the band.
  function normaliseUnits(units, grid, f0, f1, mode) {
    let fb = f1;
    units.forEach((u) => (fb = Math.min(fb, u.nyq)));
    const dfHz = (grid[1] - grid[0]) * 1000;
    units.forEach((u) => {
      let s = 0,
        mx = 0;
      for (let b = 0; b < grid.length; b++) {
        const f = grid[b];
        if (f < f0 - 1e-9) continue;
        if (f > fb + 1e-9) break;
        const v = u.g[b];
        if (!isFinite(v)) continue;
        s += v * dfHz;
        if (v > mx) mx = v;
      }
      const d = mode === "peak" ? mx : s;
      u.k = d > 0 ? 1 / d : 0;
    });
    return [f0, fb];
  }

  // Bin-by-bin mean, sample SD and count over the units — or, given keyOf,
  // over the keys (recordings or specimens), each the mean of its own
  // selections, so that many selections from one animal count once.
  function poolStats(units, nb, keyOf) {
    const groups = new Map();
    units.forEach((u, i) => {
      const key = keyOf ? keyOf(u) : i;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(u);
    });
    const vals = [...groups.values()].map((list) => {
      const v = new Float64Array(nb);
      for (let b = 0; b < nb; b++) {
        let s = 0,
          c = 0;
        for (const m of list) {
          const x = m.g[b];
          if (isFinite(x)) {
            s += x * m.k;
            c++;
          }
        }
        v[b] = c ? s / c : NaN;
      }
      return v;
    });
    const mean = new Float64Array(nb);
    const sd = new Float64Array(nb);
    const cnt = new Uint32Array(nb);
    for (let b = 0; b < nb; b++) {
      let s = 0,
        sq = 0,
        c = 0;
      for (const v of vals) {
        const x = v[b];
        if (!isFinite(x)) continue;
        s += x;
        sq += x * x;
        c++;
      }
      cnt[b] = c;
      if (!c) {
        mean[b] = sd[b] = NaN;
        continue;
      }
      const m = s / c;
      mean[b] = m;
      sd[b] = c > 1 ? Math.sqrt(Math.max(0, (sq - c * m * m) / (c - 1))) : 0;
    }
    return { mean, sd, cnt, nUnits: vals.length, nRec: new Set(units.map((u) => u.rec)).size };
  }

  // ── Groups ──
  // Optionally the spectra are drawn by group instead of by label: each
  // label can be given a group name (e.g. S1A, S2A, S3A → A), and labels
  // with the same group are pooled into one curve, as if they had one label.
  // A label without a group name stays on its own. The Difference PSD then
  // picks groups instead of labels. Kept per label, in both modes.
  let msGroupOf = {}; // label -> group name ("" = its own)

  function groupsOn() {
    return !!$("msGroupOn")?.checked;
  }
  function groupOf(label) {
    if (!groupsOn()) return label;
    const g = String(msGroupOf[label] || "").trim();
    return g || label;
  }
  function groupColor(g) {
    return msMode === "tables" ? colorOf(g) : brushColorOf(g);
  }
  // The labels that can be grouped, in plotting order.
  function baseLabels() {
    if (msMode === "tables") return classOrder().filter((l) => !msClassOff.has(l));
    const seen = [];
    msSels.forEach((s) => !seen.includes(s.name) && seen.push(s.name));
    return seen;
  }
  // The groups in plotting order (first appearance of their labels).
  function groupOrder() {
    const out = [];
    baseLabels().forEach((l) => {
      const g = groupOf(l);
      if (!out.includes(g)) out.push(g);
    });
    return out;
  }

  // Fill empty group names from the labels: what follows the last digit,
  // so "S1A" → "A", "M3_closing" → "closing". Labels without a digit are
  // left alone.
  function msGroupSuggest() {
    baseLabels().forEach((l) => {
      if (String(msGroupOf[l] || "").trim()) return;
      const m = /\d([^\d]+)$/.exec(l);
      if (!m) return;
      const g = m[1].replace(/^[\s_.\-:]+|[\s_.\-:]+$/g, "");
      if (g) msGroupOf[l] = g;
    });
    const on = $("msGroupOn");
    if (on) on.checked = true;
    renderGroups(true);
    msDraw();
  }

  // Move a label one place up (earlier: drawn underneath) or down in the
  // plotting order. Brush mode reorders the selections, keeping each
  // label's selections together; table mode ranks the classes.
  function msMoveLabel(label, dir) {
    const labels = baseLabels();
    const i = labels.indexOf(label),
      j = i + dir;
    if (i < 0 || j < 0 || j >= labels.length) return;
    [labels[i], labels[j]] = [labels[j], labels[i]];
    if (msMode === "tables") {
      const rest = classOrder().filter((l) => !labels.includes(l));
      msClassRank = labels.concat(rest);
      renderGroups(true);
      msRecompute();
      return;
    }
    const rank = (n) => labels.indexOf(n);
    msSels = msSels.map((s, k) => [s, k]).sort((a, b) => rank(a[0].name) - rank(b[0].name) || a[1] - b[1]).map((x) => x[0]);
    msUpdateUi();
    renderGroups(true);
    msDraw();
  }

  function renderGroups(force) {
    const box = $("msGroupList");
    if (!box) return;
    if (!force && box.contains(document.activeElement)) return; // typing in it
    box.innerHTML = "";
    const labels = baseLabels();
    if (!labels.length) {
      box.appendChild(el("div", "color:var(--txt2);font-size:11px", "No labels yet."));
      return;
    }
    const dl = $("msGroupNames");
    if (dl) {
      dl.innerHTML = "";
      [...new Set(Object.values(msGroupOf).map((g) => String(g || "").trim()).filter(Boolean))].forEach((g) => {
        const o = document.createElement("option");
        o.value = g;
        dl.appendChild(o);
      });
    }
    labels.forEach((l, idx) => {
      const row = el("div", "display:flex;gap:4px;align-items:center;font-size:11px");
      const name = el("span", "flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap", l);
      name.title = l;
      const inp = document.createElement("input");
      inp.type = "text";
      inp.value = msGroupOf[l] || "";
      inp.placeholder = "(own)";
      inp.setAttribute("list", "msGroupNames");
      inp.style.cssText = "width:64px;font-size:11px";
      inp.title = "Group of this label: labels with the same group are pooled into one curve. Empty: the label stays on its own.";
      inp.onchange = () => {
        msGroupOf[l] = inp.value.trim();
        renderGroups(true);
        msDraw();
      };
      const mv = "font-size:9px;padding:0 4px;line-height:14px";
      const up = document.createElement("button");
      up.textContent = "▲";
      up.style.cssText = mv;
      up.disabled = idx === 0;
      up.title = "Plot earlier (underneath)";
      up.onclick = () => msMoveLabel(l, -1);
      const dn = document.createElement("button");
      dn.textContent = "▼";
      dn.style.cssText = mv;
      dn.disabled = idx === labels.length - 1;
      dn.title = "Plot later (on top)";
      dn.onclick = () => msMoveLabel(l, 1);
      row.append(name, inp, up, dn);
      box.appendChild(row);
    });
    if (!groupsOn()) return;
    // The groups, with their colours (click to change).
    const sum = el("div", "display:flex;flex-wrap:wrap;gap:6px;margin-top:4px;font-size:11px;color:var(--txt2)");
    groupOrder().forEach((g) => {
      const n = labels.filter((l) => groupOf(l) === g).length;
      const it = el("span", "display:flex;align-items:center;gap:3px");
      const sw = document.createElement("button");
      sw.style.cssText = `width:12px;height:12px;padding:0;border:1px solid #888;border-radius:3px;background:${groupColor(g)};cursor:pointer`;
      sw.title = `${colorName(groupColor(g))}: colour of group “${g}”; click to change`;
      sw.onclick = (ev) => {
        ev.stopPropagation();
        openColorPicker(sw, {
          label: g,
          get: () => groupColor(g),
          setFor: (lab, hex) => (msMode === "tables" ? setClassColor(lab, hex) : setBrushColor(lab, hex)),
          labels: groupOrder,
          after: () => {
            renderGroups(true);
            msDraw();
            if (msMode === "tables") msDrawViewer();
          },
        });
      };
      it.append(sw, el("span", "", n > 1 ? `${g} (${n})` : g));
      sum.appendChild(it);
    });
    box.appendChild(sum);
  }

  // The class spectra for the range shown: units normalised, pooled per
  // class (msClassSpecs, for the class counts) and per plotted curve
  // (msPlotSpecs: the classes, or the groups), then all curves divided by
  // the highest mean in the range (so the tallest peak is 1 and the curves
  // keep their relative levels).
  let msNormBand = null;
  let msPlotSpecs = [];
  function classStats() {
    msClassSpecs = [];
    msPlotSpecs = [];
    if (!msGridF || !msUnits.length) return;
    const grid = msGridF;
    const nb = grid.length;
    const [f0, f1] = freqRange(grid[nb - 1]);
    msNormBand = normaliseUnits(msUnits, grid, f0, f1, normMode());
    const keyOf = unitKeyFn();
    const spec = (label, mine) => {
      const st = poolStats(mine, nb, keyOf);
      return { label, color: colorOf(label), n: mine.length, nRec: st.nRec, nUnits: st.nUnits, freqs: grid, amp: st.mean, sd: st.sd, cnt: st.cnt };
    };
    classOrder().forEach((label) => {
      const mine = msUnits.filter((u) => u.label === label);
      if (mine.length) msClassSpecs.push(spec(label, mine));
    });
    if (groupsOn())
      groupOrder().forEach((g) => {
        const mine = msUnits.filter((u) => groupOf(u.label) === g);
        if (mine.length) msPlotSpecs.push(spec(g, mine));
      });
    else msPlotSpecs = msClassSpecs;
    let top = 0;
    msPlotSpecs.forEach((c) => {
      for (let b = 0; b < nb; b++) {
        if (grid[b] < f0 || grid[b] > f1) continue;
        if (c.amp[b] > top) top = c.amp[b];
      }
    });
    const k = top > 0 ? 1 / top : 1;
    msPlotSpecs.forEach((c) => {
      for (let b = 0; b < nb; b++) {
        c.amp[b] *= k;
        c.sd[b] *= k;
      }
    });
  }

  // opts.keepRows: leave the selections list alone (a label typed in it is
  // being committed; rebuilding the list would steal the focus).
  async function msRecompute(opts) {
    const w = wl();
    let fresh = 0;
    msRows.forEach((r) => {
      const e = r.on ? rowEntry(r) : null;
      if (e && !r.specKey.endsWith("|" + w)) fresh += (r.t1 - r.t0) * e.rate;
    });
    if (fresh > 1_500_000 && typeof withBusy === "function")
      await withBusy("Class mean spectra…", async () => computeClasses());
    else computeClasses();
    if (msMode === "tables") {
      msRenderTables();
      renderLabelList();
      if (!(opts && opts.keepRows)) msRenderRows();
      msUpdateTablesUi();
      msDraw();
      msDrawViewer();
    } else msRenderTables();
  }

  // ── Table-mode panels ──
  function el(tag, css, text) {
    const e = document.createElement(tag);
    if (css) e.style.cssText = css;
    if (text != null) e.textContent = text;
    return e;
  }

  function msRenderTables() {
    const box = $("msTableList");
    if (!box) return;
    box.innerHTML = "";
    if (!msTables.length) {
      box.appendChild(el("div", "color:var(--txt2);font-size:11px", "No tables imported."));
      return;
    }
    const lib = libList();
    msTables.forEach((t) => {
      const rows = msRows.filter((r) => r.tableId === t.id);
      const ok = rows.filter((r) => !rowProblem(r, rowEntry(r))).length;
      const card = el("div", "border:1px solid var(--border);border-radius:4px;padding:3px 5px;font-size:11px;display:flex;flex-direction:column;gap:2px");
      const top = el("div", "display:flex;align-items:center;gap:4px");
      const nm = el("span", "flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600", t.name);
      nm.title = t.name;
      const x = el("button", "font-size:10px", "×");
      x.className = "xbtn";
      x.title = "Remove this table";
      x.onclick = () => msRemoveTable(t.id);
      const use = document.createElement("input");
      use.type = "checkbox";
      use.checked = tableUsed(t);
      use.title = "Use this table. Unticked, its selections are left out of the spectra, the classes, the list and the viewer (their own settings are kept).";
      use.onchange = () => msUseTable(t.id, use.checked);
      top.prepend(use);
      top.append(nm, x);
      card.appendChild(top);
      if (!tableUsed(t)) card.style.opacity = "0.55";
      const grp = groupingOf(t);
      if (grp) {
        const g = el("div", "color:var(--accent,#2d6cdf)",
          `⊃ Groups the selections of "${grp.of.name}" (about ${grp.per.toFixed(1)} in each${grp.groups < rows.length ? `, ${grp.groups} of ${rows.length}` : ""}): motifs, echemes or similar. Decide whether to use this level.`);
        g.title = "Each of these selections encloses two or more selections of the other table. Using both counts the same sound twice, at two levels.";
        card.appendChild(g);
      }
      const info = el("div", `color:${ok < rows.length ? "#d29922" : "var(--txt3)"}`,
        `${rows.length} selection${rows.length === 1 ? "" : "s"}, ${ok} matched` +
          (t.dupes ? `, ${t.dupes} duplicate view row${t.dupes === 1 ? "" : "s"} skipped` : "") +
          (t.skipped ? `, ${t.skipped} unreadable` : ""));
      card.appendChild(info);
      const rep = repeatedRows(t).length;
      if (rep) {
        const w = el("div", "color:#d29922",
          `⚠ ${rep} selection${rep === 1 ? " repeats" : "s repeat"} one in another table (same recording and times); untick ${rep === 1 ? "it" : "them"} or remove a table so ${rep === 1 ? "it is" : "they are"} not counted twice`);
        card.appendChild(w);
      }
      {
        const sel = document.createElement("select");
        sel.style.cssText = "font-size:11px;width:100%";
        const o0 = document.createElement("option");
        o0.value = "";
        if (t.hasFile) {
          // Which recordings the Begin File names matched, and which not.
          const names = new Map();
          const miss = new Set();
          rows.forEach((r) => {
            const e = r.file ? matchEntry(stemOf(r.file)) : null;
            if (e) names.set(e.id, e.name);
            else if (r.file) miss.add(r.file);
          });
          o0.textContent = names.size
            ? `Auto (Begin File): ${[...names.values()].join(", ")}` + (miss.size ? ` — ${miss.size} file name(s) unmatched` : "")
            : "Auto (Begin File): no match — pick a recording";
          if (miss.size && t.libId == null)
            card.appendChild(el("div", "color:#d29922", `⚠ No loaded recording matches: ${[...miss].join("; ")}`));
        } else {
          const auto = tableEntry({ ...t, libId: null });
          o0.textContent = auto ? `Auto: ${auto.name}` : "Auto: no match — pick a recording";
        }
        sel.appendChild(o0);
        lib.forEach((e) => {
          const o = document.createElement("option");
          o.value = String(e.id);
          o.textContent = e.name;
          sel.appendChild(o);
        });
        sel.value = t.libId != null && lib.some((e) => e.id === t.libId) ? String(t.libId) : "";
        sel.title = t.hasFile
          ? "The recording this table's times refer to. Auto follows the Begin File column; choosing a recording here puts every row of the table on it."
          : "The recording this table's times refer to";
        sel.onchange = () => {
          t.libId = sel.value ? parseInt(sel.value, 10) : null;
          msRecompute();
        };
        card.appendChild(sel);
      }
      box.appendChild(card);
    });
  }

  function msRenderClasses() {
    const box = $("msClassList");
    if (!box) return;
    box.innerHTML = "";
    const order = classOrder();
    if (!order.length) {
      box.appendChild(el("div", "color:var(--txt2);font-size:11px", "No classes yet."));
      return;
    }
    const used = {};
    msClassSpecs.forEach((c) => (used[c.label] = c.n));
    order.forEach((label, idx) => {
      const total = liveRows().filter((r) => labelOf(r) === label).length;
      const row = el("div", "display:flex;align-items:center;gap:4px;font-size:11px");
      const key = el("span", "width:10px;color:var(--txt3);font-size:10px;text-align:right;flex-shrink:0", idx < 9 ? String(idx + 1) : "");
      if (idx < 9) key.title = `Press ${idx + 1} in the viewer or the list to give the picked selections this label`;
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = !msClassOff.has(label);
      cb.title = "Plot this class";
      cb.onchange = () => {
        if (cb.checked) msClassOff.delete(label);
        else msClassOff.add(label);
        msRecompute({ keepRows: true });
      };
      const col = document.createElement("button");
      const cur = colorOf(label);
      col.style.cssText = `width:22px;height:16px;padding:0;border:1px solid #888;border-radius:3px;background:${cur};flex-shrink:0;cursor:pointer`;
      col.title = `${colorName(cur)} — click for colour-blind-safe palettes`;
      col.onclick = (ev) => {
        ev.stopPropagation();
        openColorPicker(col, label);
      };
      const name = document.createElement("input");
      name.type = "text";
      name.value = label;
      name.title = "Rename the class: every selection with this label gets the new one (a name already in use merges the two classes)";
      name.style.cssText = "flex:1;min-width:0;font-size:11px";
      name.onchange = () => msRenameClass(label, name.value);
      const n = el("span", "color:var(--txt3);white-space:nowrap", `${used[label] || 0}/${total}`);
      n.title = `${used[label] || 0} of ${total} selections in this class are plotted`;
      row.append(key, cb, col, name, n);
      box.appendChild(row);
    });
  }

  // ── Class colours: colour-blind-safe presets ──
  // Named, published palettes, so a figure's colours can be cited and
  // reproduced exactly (the hex codes are shown on every swatch). The first
  // is the recommended one: ten colours, designed for colour-vision
  // deficiency, and the default colour cycle of matplotlib's
  // "tableau-colorblind10" style.
  const CB_PALETTES = [
    {
      name: "Tableau Colorblind 10",
      ref: "Tableau's Color Blind 10 palette (M. Stone); matplotlib style 'tableau-colorblind10'",
      recommended: true,
      colors: [
        ["blue", "#006BA4"], ["orange", "#FF800E"], ["light grey", "#ABABAB"], ["dark grey", "#595959"],
        ["mid blue", "#5F9ED1"], ["dark orange", "#C85200"], ["grey", "#898989"], ["light blue", "#A2C8EC"],
        ["light orange", "#FFBC79"], ["pale grey", "#CFCFCF"],
      ],
    },
    {
      name: "Okabe–Ito",
      ref: "Okabe & Ito 2008; Wong 2011, Nature Methods",
      colors: [
        ["orange", "#E69F00"], ["sky blue", "#56B4E9"], ["bluish green", "#009E73"], ["yellow", "#F0E442"],
        ["blue", "#0072B2"], ["vermillion", "#D55E00"], ["reddish purple", "#CC79A7"], ["black", "#000000"],
      ],
    },
    {
      name: "Tol Bright",
      ref: "Paul Tol, personal.sron.nl/~pault",
      colors: [
        ["blue", "#4477AA"], ["red", "#EE6677"], ["green", "#228833"], ["yellow", "#CCBB44"],
        ["cyan", "#66CCEE"], ["purple", "#AA3377"], ["grey", "#BBBBBB"],
      ],
    },
    {
      name: "Tol Vibrant",
      ref: "Paul Tol, personal.sron.nl/~pault",
      colors: [
        ["orange", "#EE7733"], ["blue", "#0077BB"], ["cyan", "#33BBEE"], ["magenta", "#EE3377"],
        ["red", "#CC3311"], ["teal", "#009988"], ["grey", "#BBBBBB"],
      ],
    },
    {
      name: "Tol Muted",
      ref: "Paul Tol, personal.sron.nl/~pault",
      colors: [
        ["indigo", "#332288"], ["cyan", "#88CCEE"], ["teal", "#44AA99"], ["green", "#117733"], ["olive", "#999933"],
        ["sand", "#DDCC77"], ["rose", "#CC6677"], ["wine", "#882255"], ["purple", "#AA4499"],
      ],
    },
    {
      name: "Viridis (6)",
      ref: "matplotlib viridis, 6 evenly spaced steps",
      colors: [
        ["1", "#440154"], ["2", "#414487"], ["3", "#2A788E"], ["4", "#22A884"], ["5", "#7AD151"], ["6", "#FDE725"],
      ],
    },
  ];

  function colorName(hex) {
    const h = String(hex).toUpperCase();
    for (const p of CB_PALETTES) for (const [n, c] of p.colors) if (c === h) return `${p.name} ${n} ${c}`;
    return h;
  }

  function setClassColor(label, hex) {
    msClassColor[label] = hex;
    msClassSpecs.forEach((c) => c.label === label && (c.color = hex));
    msPlotSpecs.forEach((c) => c.label === label && (c.color = hex));
  }

  function afterColorChange() {
    msRenderClasses();
    msRenderRows();
    msDraw();
    msDrawViewer();
  }

  // Brush mode keeps its own label -> colour map (msBrushColor); each
  // selection carries a copy of its label's colour.
  function setBrushColor(label, hex) {
    msBrushColor[label] = hex;
    msSels.forEach((s) => s.name === label && (s.color = hex));
  }

  // What the colour picker edits. Both modes colour by label; they differ
  // in where the colours live and what has to redraw.
  //   get()        the label's current colour
  //   setFor(l, h) give label l colour h (no redraw)
  //   labels()     every label, in plotting order ("Apply to all")
  //   after()      redraw once the colours are set
  function classColorTarget(label) {
    return { label, get: () => colorOf(label), setFor: setClassColor, labels: classOrder, after: afterColorChange };
  }
  function brushColorTarget(label) {
    return {
      label,
      get: () => brushColorOf(label),
      setFor: setBrushColor,
      labels: () => [...new Set(msSels.map((s) => s.name))],
      after: () => {
        msUpdateUi();
        msDraw();
      },
    };
  }

  const isHex = (v) => /^#[0-9a-f]{6}$/i.test(v);
  const hexToRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const rgbToHex = (rgb) =>
    "#" +
    rgb
      .map((v) => Math.max(0, Math.min(255, Math.round(v) || 0)).toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase();

  // Clipboard API first; the textarea fallback covers a webview that
  // refuses it.
  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_) {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.cssText = "position:fixed;left:-9999px;opacity:0";
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try {
        ok = document.execCommand("copy");
      } catch (_) {}
      ta.remove();
      return ok;
    }
  }

  let pickerEl = null;
  // True while the screen eyedropper runs: its click lands outside the
  // popover and its Esc cancels it, and neither should close the popover.
  let pickerBusy = false;
  function closeColorPicker() {
    if (pickerEl) pickerEl.remove();
    pickerEl = null;
    document.removeEventListener("mousedown", pickerOutside, true);
    document.removeEventListener("keydown", pickerEsc, true);
  }
  function pickerOutside(ev) {
    if (!pickerBusy && pickerEl && !pickerEl.contains(ev.target)) closeColorPicker();
  }
  function pickerEsc(ev) {
    if (!pickerBusy && ev.key === "Escape") closeColorPicker();
  }

  // Three ways to choose: a swatch from the colour-blind-safe palettes
  // (applies at once), or a custom colour built in the bottom section from
  // hex, R/G/B, the system colour dialog or a pick from the screen, which
  // is previewed and applied with Apply/Enter. Copy puts the custom
  // colour's hex code on the clipboard.
  // `target` is a classColorTarget/brushColorTarget; a bare label means a
  // table-mode class.
  function openColorPicker(anchor, target) {
    if (typeof target === "string") target = classColorTarget(target);
    const label = target.label;
    closeColorPicker();
    const cur = String(target.get()).toUpperCase();
    const commit = (hex) => {
      target.setFor(label, hex.toUpperCase());
      closeColorPicker();
      target.after();
    };
    const pop = el("div",
      "position:fixed;z-index:9999;background:#fff;color:#222;border:1px solid #999;border-radius:5px;" +
        "box-shadow:0 4px 14px rgba(0,0,0,.35);padding:8px;font:11px Arial,sans-serif;width:286px");
    pop.id = "msColorPicker";
    pop.appendChild(el("div", "font-weight:600;margin-bottom:6px", `Colour of “${label}”`));
    CB_PALETTES.forEach((p) => {
      const head = el("div", "display:flex;align-items:center;margin:4px 0 2px");
      const nm = el("span", "flex:1;color:#444" + (p.recommended ? ";font-weight:600" : ""),
        p.recommended ? `${p.name} (recommended)` : p.name);
      nm.title = p.ref;
      const all = el("a", "color:#2d6cdf;cursor:pointer;font-size:10px", "Apply to all");
      all.title = `Give every label the ${p.name} colours, in plotting order`;
      all.onclick = () => {
        target.labels().forEach((l, i) => target.setFor(l, p.colors[i % p.colors.length][1]));
        closeColorPicker();
        target.after();
      };
      head.append(nm, all);
      const row = el("div", "display:flex;gap:3px;flex-wrap:wrap");
      p.colors.forEach(([n, c]) => {
        const sw = el("button",
          `width:22px;height:18px;padding:0;border-radius:3px;cursor:pointer;background:${c};` +
            (c === cur ? "border:2px solid #000;outline:1px solid #fff;outline-offset:-3px" : "border:1px solid #888"));
        sw.title = `${p.name}: ${n} ${c}`;
        sw.dataset.hex = c;
        sw.onclick = () => commit(c);
        row.appendChild(sw);
      });
      pop.append(head, row);
    });

    // ── Custom colour ──
    let draft = isHex(cur) ? cur : "#000000";
    const sec = el("div", "margin-top:8px;border-top:1px solid #ddd;padding-top:6px;display:flex;flex-direction:column;gap:5px");
    sec.appendChild(el("div", "color:#444;font-weight:600", "Custom colour"));
    const inp = (w, title) => {
      const i = document.createElement("input");
      i.type = "text";
      i.title = title;
      i.style.cssText = `width:${w}px;font:11px monospace;padding:1px 3px`;
      return i;
    };
    const preview = el("span", "width:22px;height:20px;border:1px solid #888;border-radius:3px;flex-shrink:0");
    preview.title = "Preview";
    const hex = inp(66, "Hex code, e.g. #0072B2 (Enter to apply)");
    const rgb = ["R", "G", "B"].map((c) => {
      const i = inp(30, `${c}, 0–255 (Enter to apply)`);
      i.inputMode = "numeric";
      return i;
    });
    const row1 = el("div", "display:flex;align-items:center;gap:4px");
    row1.append(preview, el("span", "color:#444", "Hex"), hex);
    ["R", "G", "B"].forEach((c, k) => row1.append(el("span", "color:#444;margin-left:2px", c), rgb[k]));

    const sys = document.createElement("input");
    sys.type = "color";
    sys.style.cssText = "width:28px;height:22px;padding:0;border:none;background:none;cursor:pointer";
    sys.title = "Choose in the system colour dialog";

    // Show the draft everywhere except the field being typed in.
    const show = (from) => {
      preview.style.background = draft;
      if (from !== "hex") hex.value = draft;
      hex.style.borderColor = "";
      if (from !== "rgb") hexToRgb(draft).forEach((v, k) => (rgb[k].value = String(v)));
      rgb.forEach((i) => (i.style.borderColor = ""));
      if (from !== "sys") sys.value = draft.toLowerCase();
    };
    hex.oninput = () => {
      const v = hex.value.trim().replace(/^([0-9a-f]{6})$/i, "#$1");
      if (isHex(v)) {
        draft = v.toUpperCase();
        show("hex");
      } else hex.style.borderColor = "#e5534b";
    };
    rgb.forEach((i) => {
      i.oninput = () => {
        const vals = rgb.map((x) => x.value.trim());
        const bad = vals.map((v) => !/^\d{1,3}$/.test(v) || +v > 255);
        rgb.forEach((x, k) => (x.style.borderColor = bad[k] ? "#e5534b" : ""));
        if (bad.some(Boolean)) return;
        draft = rgbToHex(vals.map(Number));
        show("rgb");
      };
    });
    sys.oninput = () => {
      draft = sys.value.toUpperCase();
      show("sys");
    };
    [hex, ...rgb].forEach((i) => (i.onkeydown = (ev) => ev.key === "Enter" && commit(draft)));

    const row2 = el("div", "display:flex;align-items:center;gap:4px");
    row2.append(sys);
    if (typeof window.EyeDropper === "function") {
      const drop = el("button", "font-size:11px", "💧 Pick from screen");
      drop.title = "Pick a colour from anywhere on the screen";
      drop.onclick = async () => {
        pickerBusy = true;
        try {
          const r = await new window.EyeDropper().open();
          if (r && isHex(r.sRGBHex)) {
            draft = r.sRGBHex.toUpperCase();
            show();
          }
        } catch (_) {
          // cancelled
        } finally {
          // Let the Esc/click that ended the pick pass before re-arming.
          setTimeout(() => (pickerBusy = false), 0);
        }
      };
      row2.append(drop);
    }
    const copy = el("button", "font-size:11px", "📋 Copy");
    copy.title = "Copy this colour's hex code";
    copy.onclick = async () => {
      const ok = await copyText(draft);
      copy.textContent = ok ? "✓ Copied" : "Copy failed";
      setTimeout(() => (copy.textContent = "📋 Copy"), 1200);
    };
    const ok = el("button", "font-size:11px;margin-left:auto", "Apply");
    ok.className = "pri";
    ok.onclick = () => commit(draft);
    row2.append(copy, ok);
    sec.append(row1, row2);
    pop.appendChild(sec);
    show();

    document.body.appendChild(pop);
    const r = anchor.getBoundingClientRect();
    const ph = pop.offsetHeight || 300;
    pop.style.left = Math.max(4, Math.min(r.left, (window.innerWidth || 1200) - 294)) + "px";
    pop.style.top = (r.bottom + ph + 4 > (window.innerHeight || 800) ? Math.max(4, r.top - ph - 4) : r.bottom + 4) + "px";
    pickerEl = pop;
    setTimeout(() => {
      document.addEventListener("mousedown", pickerOutside, true);
      document.addEventListener("keydown", pickerEsc, true);
    }, 0);
  }

  function msRenameClass(from, to) {
    to = (to || "").trim();
    if (!to || to === from) return msRenderClasses();
    const newLabel = to === UNLABELLED ? "" : to;
    msRows.forEach((r) => {
      if (labelOf(r) === from) {
        r.label = newLabel;
        r.edited = true;
      }
    });
    if (!msClassColor[to]) msClassColor[to] = msClassColor[from];
    if (msClassOff.has(from)) {
      msClassOff.delete(from);
      msClassOff.add(to);
    }
    [msDiffA, msDiffB].forEach((set) => {
      if (set.delete(from)) set.add(to);
    });
    msClassRank = msClassRank.map((l) => (l === from ? to : l)).filter((l, i, a) => a.indexOf(l) === i);
    if (from in msGroupOf) {
      if (!msGroupOf[to]) msGroupOf[to] = msGroupOf[from];
      delete msGroupOf[from];
    }
    msRecompute();
  }

  function renderLabelList() {
    const dl = $("msLabelList");
    if (!dl) return;
    dl.innerHTML = "";
    classOrder()
      .filter((l) => l !== UNLABELLED)
      .forEach((l) => {
        const o = document.createElement("option");
        o.value = l;
        dl.appendChild(o);
      });
  }

  function msRenderRows() {
    const box = $("msRowList");
    if (!box) return;
    const scroll = box.scrollTop;
    box.innerHTML = "";
    if (!box.dataset.keys) {
      box.dataset.keys = "1";
      box.tabIndex = 0;
      box.style.outline = "none";
      box.addEventListener("keydown", msViewerKey);
    }
    if (!msRows.length) {
      box.appendChild(el("div", "color:var(--txt2);font-size:11px", "No selections."));
      return;
    }
    const multiRec = msTables.length > 1 || msTables.some((t) => t.hasFile);
    const frag = document.createDocumentFragment();
    const live = liveRows();
    if (!live.length) box.appendChild(el("div", "color:var(--txt2);font-size:11px", "No table is in use."));
    live.forEach((r) => {
      const e = rowEntry(r);
      const why = rowProblem(r, e);
      const picked = msPicked.has(r.id);
      const row = el("div",
        "display:flex;align-items:center;gap:4px;font-size:11px;padding:1px 2px;border-radius:3px;cursor:pointer" +
          (picked ? ";background:var(--accent,#2d6cdf);color:#fff" : "") +
          (r.on ? "" : ";opacity:0.5"));
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = r.on;
      cb.title = "Include this selection";
      cb.onclick = (ev) => ev.stopPropagation();
      cb.onchange = () => {
        r.on = cb.checked;
        row.style.opacity = r.on ? "" : "0.5";
        msRecompute({ keepRows: true });
      };
      const sw = el("span", `width:8px;height:8px;border-radius:2px;flex-shrink:0;background:${colorOf(labelOf(r))}`);
      const lab = document.createElement("input");
      lab.type = "text";
      lab.value = r.label;
      lab.placeholder = UNLABELLED;
      lab.setAttribute("list", "msLabelList");
      lab.style.cssText = "width:78px;font-size:11px;flex-shrink:0";
      if (r.assist && r.assist.applied && r.label) {
        lab.style.fontStyle = "italic";
        lab.title = `Labelled by the assistant (confidence ${r.assist.conf.toFixed(2)}). Type or press a number to label it by hand.`;
      } else if (r.assist && !r.assist.applied && !r.label) {
        lab.placeholder = `? ${r.assist.label}`;
        lab.style.outline = "1px solid #d29922";
        lab.title = r.assist.novel
          ? `Unlike any example; nearest class ${r.assist.label} (confidence ${r.assist.conf.toFixed(2)}). Label it by hand.`
          : `Uncertain: ${r.assist.label} (confidence ${r.assist.conf.toFixed(2)}). Label it by hand.`;
      }
      lab.onclick = (ev) => ev.stopPropagation();
      lab.onchange = () => {
        r.label = lab.value.trim();
        r.edited = true;
        r.assist = null;
        sw.style.background = colorOf(labelOf(r));
        msRecompute({ keepRows: true });
      };
      const where = (multiRec ? `${e ? stemOf(e.name) : r.file || "?"} ` : "") + `${r.t0.toFixed(2)}–${r.t1.toFixed(2)}s`;
      const meta = el("span",
        "flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" +
          (why ? ";color:#e5534b" : picked ? "" : ";color:var(--txt3)"),
        (why ? "⚠ " : "") + where);
      meta.title = (why ? why + "\n" : "") + `${tableOf(r.tableId)?.name || ""}\n${r.t0.toFixed(4)}–${r.t1.toFixed(4)} s`;
      row.append(cb, sw, lab, meta);
      row.dataset.id = String(r.id);
      if (r.id === msFocusId) row.style.boxShadow = "inset 3px 0 0 #000";
      row.onclick = (ev) => msPick(r.id, ev);
      frag.appendChild(row);
    });
    box.appendChild(frag);
    box.scrollTop = scroll;
    renderAssistInfo(); // keeps Next uncertain / Undo in step with the rows
  }

  function msPick(id, ev, opts) {
    ev = ev || {};
    if (ev.shiftKey && msLastPicked != null) {
      const ids = liveRows().map((r) => r.id);
      const a = ids.indexOf(msLastPicked);
      const b = ids.indexOf(id);
      if (a >= 0 && b >= 0) {
        if (!(ev.ctrlKey || ev.metaKey)) msPicked.clear();
        ids.slice(Math.min(a, b), Math.max(a, b) + 1).forEach((x) => msPicked.add(x));
      }
    } else if (ev.ctrlKey || ev.metaKey) {
      if (msPicked.has(id)) msPicked.delete(id);
      else msPicked.add(id);
      msLastPicked = id;
    } else {
      const only = msPicked.size === 1 && msPicked.has(id) && !(opts && opts.keep);
      msPicked.clear();
      if (!only) msPicked.add(id);
      msLastPicked = id;
    }
    msFocusId = id;
    const r = msRows.find((x) => x.id === id);
    if (r) showRow(r);
    msRenderRows();
    msUpdateTablesUi();
    msDrawViewer();
    if (opts && opts.fromViewer) {
      const rowEl = $("msRowList")?.querySelector(`[data-id="${id}"]`);
      if (rowEl && rowEl.scrollIntoView) rowEl.scrollIntoView({ block: "nearest" });
    }
  }

  // ── Selection viewer ──
  // Above the class spectra: the recording of the current selection as a
  // waveform or an amplitude envelope, every selection of that recording
  // boxed in its class colour, so selections can be heard and seen while
  // they are labelled. Not part of the exported figure.
  let msFocusId = null; // the row the viewer follows
  let msViewEntryId = null;
  let msViewT0 = 0;
  let msViewT1 = 0;
  let msViewStyle = "wave"; // "wave" | "env"
  let msViewBoxes = []; // label-track bars of the last draw: { id, x0, x1, y0, y1 }
  let msViewSpans = []; // the same selections on the waveform: { id, x0, x1, on }
  let msAudio = null; // { ctx, src }
  const peakCache = new WeakMap();

  function entryPeak(e) {
    let p = peakCache.get(e.samples);
    if (p == null) {
      p = 0;
      const a = e.samples;
      for (let i = 0; i < a.length; i++) {
        const v = Math.abs(a[i]);
        if (v > p) p = v;
      }
      peakCache.set(e.samples, p || 1);
    }
    return p || 1;
  }

  function viewEntry() {
    const lib = libList();
    return lib.find((x) => x.id === msViewEntryId) || null;
  }

  // Recordings that have at least one row, in table order.
  function viewerEntries() {
    const out = [];
    liveRows().forEach((r) => {
      const e = rowEntry(r);
      if (e && !out.includes(e)) out.push(e);
    });
    return out;
  }

  function setViewEntry(e, keepView) {
    if (!e) return;
    if (e.id !== msViewEntryId || !keepView) {
      msViewEntryId = e.id;
      msViewT0 = 0;
      msViewT1 = e.dur;
    }
  }

  // Bring a row into view: switch recording if needed; keep the zoom when
  // the selection already fits, otherwise centre on it.
  function showRow(r) {
    const e = rowEntry(r);
    if (!e) return;
    setViewEntry(e, true);
    const span = msViewT1 - msViewT0;
    const d = r.t1 - r.t0;
    if (r.t0 >= msViewT0 && r.t1 <= msViewT1) return;
    const want = Math.max(span, d * 1.5);
    let a = (r.t0 + r.t1) / 2 - want / 2;
    a = Math.max(0, Math.min(a, e.dur - want));
    msViewT0 = a;
    msViewT1 = Math.min(e.dur, a + want);
  }

  // Greedy interval partitioning of one recording's selections into lanes.
  // One block of lanes per table, in import order, so a table's selections
  // stay together; within a table, selections that overlap get extra lanes.
  // tableStart: the first lane of each table that has rows here.
  function layoutLanes(e) {
    const lane = new Map();
    const tableStart = [];
    let base = 0;
    msTables.forEach((t) => {
      if (!tableUsed(t)) return;
      const rows = msRows
        .filter((r) => r.tableId === t.id && rowEntry(r) === e)
        .sort((a, b) => a.t0 - b.t0 || a.t1 - b.t1);
      if (!rows.length) return;
      // One row per table: labels are exclusive in time, so selections that
      // overlap (by a slip when they were drawn) are drawn one behind the
      // other, the later one on top, rather than pushed to a row of their own.
      rows.forEach((r) => lane.set(r.id, base));
      tableStart.push({ lane: base, table: t });
      base += 1;
    });
    return { lane, nLanes: Math.max(1, base), tableStart };
  }

  // Rows of table t that repeat a selection of another table (same
  // recording, begin and end within 1 ms): they would be counted twice.
  function repeatedRows(t) {
    if (!tableUsed(t)) return [];
    const others = liveRows().filter((r) => r.tableId !== t.id).map((r) => ({ r, e: rowEntry(r) }));
    return msRows.filter((r) => {
      if (r.tableId !== t.id) return false;
      const e = rowEntry(r);
      return e && others.some((o) => o.e === e && Math.abs(o.r.t0 - r.t0) < 0.001 && Math.abs(o.r.t1 - r.t1) < 0.001);
    });
  }

  function buildViewer() {
    const box = $("msViewer");
    if (!box || box.dataset.built) return;
    box.dataset.built = "1";
    box.innerHTML = "";
    const bar = el("div", "display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11px;color:#333;margin-bottom:4px");
    const rec = document.createElement("select");
    rec.id = "msViewRec";
    rec.style.cssText = "font-size:11px;max-width:320px";
    rec.title = "The recording shown: the viewer shows one recording at a time, with only its own selections";
    rec.onchange = () => {
      const e = libList().find((x) => String(x.id) === rec.value);
      setViewEntry(e, false);
      msDrawViewer();
    };
    const sty = document.createElement("select");
    sty.style.cssText = "font-size:11px";
    [["wave", "Waveform"], ["env", "Envelope"]].forEach(([v, t]) => {
      const o = document.createElement("option");
      o.value = v;
      o.textContent = t;
      sty.appendChild(o);
    });
    sty.onchange = () => {
      msViewStyle = sty.value;
      msDrawViewer();
    };
    const btn = (txt, title, fn) => {
      const b = el("button", "font-size:11px;padding:1px 6px", txt);
      b.title = title;
      b.onclick = fn;
      return b;
    };
    // Step through the recordings, with "2 of 3" so it is plain that the
    // viewer shows one recording at a time.
    const stepRec = (d) => {
      const list = viewerEntries();
      if (list.length < 2) return;
      const i = Math.max(0, list.indexOf(viewEntry()));
      setViewEntry(list[(i + d + list.length) % list.length], false);
      msDrawViewer();
    };
    const recN = el("span", "color:#333;font-weight:600;white-space:nowrap", "");
    recN.id = "msViewRecN";
    bar.append(
      btn("⏮", "Previous recording", () => stepRec(-1)),
      rec,
      btn("⏭", "Next recording", () => stepRec(1)),
      recN,
      sty,
      btn("◀", "Previous selection (←)", () => msStep(-1)),
      btn("▶", "Next selection (→)", () => msStep(1)),
      btn("♪ Play", "Play the picked selection (Space)", () => msPlayFocus()),
      el("span", "width:6px"),
      btn("−", "Zoom out in time (−)", () => msZoom(1.6)),
      btn("+", "Zoom in in time (+)", () => msZoom(1 / 1.6)),
      btn("⤢ Selection", "Zoom to the current selection (Z)", () => msZoomToFocus()),
      btn("Fit", "Show the whole recording (F, or double-click)", () => msZoomFit()),
      el("span", "color:#333;font-variant-numeric:tabular-nums", ""),
      el("span", "color:#777;font-size:10px;margin-left:auto",
        "Drag to zoom in time · wheel zoom · Alt-drag or Shift+wheel pan · click a box to pick · ←/→ step · 1–9 label · Space play"),
    );
    bar.children[bar.children.length - 2].id = "msViewSpan";
    const cv = document.createElement("canvas");
    cv.id = "msViewCanvas";
    cv.tabIndex = 0;
    cv.style.cssText = "display:block;width:100%;height:170px;border:1px solid #ccc;border-radius:3px;outline:none;cursor:pointer;background:#fff";
    box.append(bar, cv);
    attachViewerInput(cv);
  }

  function msDrawViewer() {
    const box = $("msViewer");
    if (!box) return;
    const on = msMode === "tables" && liveRows().length > 0;
    box.style.display = on ? "" : "none";
    if (!on) return;
    buildViewer();
    const entries = viewerEntries();
    if (!viewEntry() || !entries.includes(viewEntry())) setViewEntry(entries[0], false);
    const e = viewEntry();
    const rec = $("msViewRec");
    rec.innerHTML = "";
    entries.forEach((x) => {
      const o = document.createElement("option");
      o.value = String(x.id);
      o.textContent = x.name;
      rec.appendChild(o);
    });
    if (e) rec.value = String(e.id);
    const recN = $("msViewRecN");
    if (recN) {
      const i = entries.indexOf(e);
      recN.textContent = entries.length > 1 ? `recording ${i + 1} of ${entries.length}` : "";
    }
    rec.style.fontWeight = entries.length > 1 ? "600" : "";
    const cv = $("msViewCanvas");
    const dpr = window.devicePixelRatio || 1;
    const W = Math.max(300, cv.clientWidth || 800);
    // Layout, top to bottom: the waveform at full height, shaded where the
    // included selections are; under it a label track, one row per table
    // (each selection a bar with its label, later ones on top);
    // then the time axis.
    const LANE_H = 17;
    const lanes = e ? layoutLanes(e) : { lane: new Map(), nLanes: 1 };
    const wavTop = 4,
      wavH = 120;
    const trackTop = wavTop + wavH + 4;
    const trackH = Math.min(8, lanes.nLanes) * LANE_H;
    const axisTop = trackTop + trackH + 2;
    const H = axisTop + 20;
    cv.style.height = H + "px";
    cv.width = W * dpr;
    cv.height = H * dpr;
    const ctx = cv.getContext && cv.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, W, H);
    msViewBoxes = [];
    msViewSpans = [];
    if (!e) {
      ctx.fillStyle = "#666";
      ctx.font = "12px Arial";
      ctx.fillText("No selection is matched to a loaded recording.", 10, 24);
      return;
    }
    const L = 8,
      R = 8;
    const pw = W - L - R;
    const t0 = msViewT0,
      t1 = Math.max(msViewT0 + 1e-4, msViewT1);
    const tX = (t) => L + ((t - t0) / (t1 - t0)) * pw;
    const spanEl = $("msViewSpan");
    if (spanEl) {
      const d = t1 - t0;
      const dp = d < 0.1 ? 4 : d < 10 ? 3 : 2;
      spanEl.textContent = `${t0.toFixed(dp)}–${t1.toFixed(dp)} s` + (d < e.dur - 1e-6 ? ` (${(d < 1 ? (d * 1000).toFixed(0) + " ms" : d.toFixed(2) + " s")} of ${e.dur.toFixed(2)} s)` : "");
    }
    // In time order, so a selection overlapping the previous one is drawn on top.
    const mine = liveRows()
      .filter((r) => rowEntry(r) === e && r.t1 > t0 && r.t0 < t1)
      .sort((p, q) => p.t0 - q.t0 || p.t1 - q.t1);
    const xs = (r) => [Math.max(L, tX(r.t0)), Math.min(L + pw, tX(r.t1))];

    // Shading on the waveform: included selections only, full height.
    mine.forEach((r) => {
      const [x0, x1] = xs(r);
      msViewSpans.push({ id: r.id, x0, x1, on: r.on });
      if (!r.on) return;
      ctx.globalAlpha = 0.2;
      ctx.fillStyle = colorOf(labelOf(r));
      ctx.fillRect(x0, wavTop, Math.max(1, x1 - x0), wavH);
      ctx.globalAlpha = 1;
    });

    // The trace
    const a = e.samples;
    const pk = entryPeak(e);
    const i0 = Math.max(0, Math.floor(t0 * e.rate));
    const i1 = Math.min(a.length, Math.ceil(t1 * e.rate));
    const n = Math.max(1, i1 - i0);
    const cols = Math.max(1, Math.floor(pw));
    ctx.strokeStyle = "#222";
    ctx.fillStyle = "#333";
    ctx.lineWidth = 1;
    const mid = wavTop + wavH / 2;
    const amp = (v) => (v / pk) * (wavH / 2) * 0.95;
    if (msViewStyle === "env") {
      ctx.beginPath();
      ctx.moveTo(L, wavTop + wavH);
      for (let c = 0; c < cols; c++) {
        const s = i0 + Math.floor((c * n) / cols);
        const end = Math.max(s + 1, i0 + Math.floor(((c + 1) * n) / cols));
        let m = 0;
        for (let i = s; i < end && i < a.length; i++) {
          const v = Math.abs(a[i]);
          if (v > m) m = v;
        }
        ctx.lineTo(L + c + 0.5, wavTop + wavH - (m / pk) * wavH * 0.95);
      }
      ctx.lineTo(L + cols, wavTop + wavH);
      ctx.closePath();
      ctx.globalAlpha = 0.85;
      ctx.fill();
      ctx.globalAlpha = 1;
    } else if (n <= cols * 2) {
      ctx.beginPath();
      for (let i = i0; i < i1; i++) {
        const x = tX(i / e.rate);
        const y = mid - amp(a[i]);
        if (i === i0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    } else {
      ctx.beginPath();
      for (let c = 0; c < cols; c++) {
        const s = i0 + Math.floor((c * n) / cols);
        const end = Math.max(s + 1, i0 + Math.floor(((c + 1) * n) / cols));
        let lo = a[s],
          hi = a[s];
        for (let i = s + 1; i < end; i++) {
          const v = a[i];
          if (v < lo) lo = v;
          else if (v > hi) hi = v;
        }
        const x = L + c + 0.5;
        ctx.moveTo(x, mid - amp(hi));
        ctx.lineTo(x, mid - amp(lo) + 0.5);
      }
      ctx.stroke();
    }

    // Picked selections: outlined on the waveform too
    mine.forEach((r) => {
      if (!msPicked.has(r.id)) return;
      const [x0, x1] = xs(r);
      ctx.strokeStyle = "#000";
      ctx.lineWidth = 1.5;
      ctx.strokeRect(x0 + 0.5, wavTop + 0.5, Math.max(1, x1 - x0 - 1), wavH - 1);
      ctx.lineWidth = 1;
    });

    // Label track
    ctx.fillStyle = "#f4f4f4";
    ctx.fillRect(L, trackTop, pw, trackH);
    lanes.tableStart.forEach((b, i) => {
      if (!i || b.lane >= 8) return;
      ctx.strokeStyle = "#bbb";
      ctx.beginPath();
      ctx.moveTo(L, trackTop + b.lane * LANE_H + 0.5);
      ctx.lineTo(L + pw, trackTop + b.lane * LANE_H + 0.5);
      ctx.stroke();
    });
    ctx.font = "11px Arial";
    ctx.textBaseline = "middle";
    mine.forEach((r) => {
      const k = lanes.lane.get(r.id);
      if (k >= 8) return; // more than 8 overlapping: the rest are not drawn
      const [x0, x1] = xs(r);
      const y0 = trackTop + k * LANE_H + 1;
      const h = LANE_H - 2;
      const c = colorOf(labelOf(r));
      const w = Math.max(2, x1 - x0);
      if (r.on) {
        ctx.fillStyle = c;
        ctx.fillRect(x0, y0, w, h);
      } else {
        ctx.fillStyle = "#e6e6e6";
        ctx.fillRect(x0, y0, w, h);
        ctx.strokeStyle = "#999";
        ctx.setLineDash([3, 2]);
        ctx.strokeRect(x0 + 0.5, y0 + 0.5, w - 1, h - 1);
        ctx.setLineDash([]);
      }
      if (msPicked.has(r.id)) {
        ctx.strokeStyle = "#000";
        ctx.lineWidth = 2;
        ctx.strokeRect(x0 + 1, y0 + 1, w - 2, h - 2);
        ctx.lineWidth = 1;
      }
      const text = labelOf(r) + (r.on ? "" : " (out)");
      if (w > 12) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(x0, y0, w, h);
        ctx.clip();
        ctx.fillStyle = r.on ? "#fff" : "#666";
        ctx.fillText(text, x0 + 3, y0 + h / 2 + 0.5);
        ctx.restore();
      }
      if (r.id === msFocusId) {
        ctx.fillStyle = "#000";
        ctx.beginPath();
        const xm = (x0 + x1) / 2;
        ctx.moveTo(xm - 5, wavTop + wavH);
        ctx.lineTo(xm + 5, wavTop + wavH);
        ctx.lineTo(xm, wavTop + wavH - 7);
        ctx.fill();
      }
      msViewBoxes.push({ id: r.id, x0, x1, y0, y1: y0 + h });
    });

    // Time axis
    ctx.textBaseline = "top";
    ctx.strokeStyle = "#000";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(L, axisTop + 0.5);
    ctx.lineTo(L + pw, axisTop + 0.5);
    ctx.stroke();
    ctx.fillStyle = "#222";
    ctx.textAlign = "center";
    niceTicks(t0, t1, 10).forEach((t) => {
      const x = tX(t);
      if (x < L - 1 || x > L + pw + 1) return;
      ctx.beginPath();
      ctx.moveTo(x, axisTop);
      ctx.lineTo(x, axisTop + 4);
      ctx.stroke();
      ctx.fillText(fmtTick(t), x, axisTop + 6);
    });
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    if ($("msFigWave")?.checked) {
      clearTimeout(figWaveTimer);
      figWaveTimer = setTimeout(() => msMode === "tables" && msDrawClasses(), 120);
    }
  }
  let figWaveTimer = null;

  // ── Time zoom ──
  function setView(a, b) {
    const e = viewEntry();
    if (!e) return;
    const span = Math.max(0.005, Math.min(e.dur, b - a));
    a = Math.max(0, Math.min(a, e.dur - span));
    msViewT0 = a;
    msViewT1 = a + span;
  }

  // k < 1 zooms in, around the centre (or around time `at`).
  function msZoom(k, at) {
    if (!viewEntry()) return;
    const c = at != null ? at : (msViewT0 + msViewT1) / 2;
    setView(c - (c - msViewT0) * k, c + (msViewT1 - c) * k);
    msDrawViewer();
  }

  function msZoomFit() {
    const e = viewEntry();
    if (!e) return;
    msViewT0 = 0;
    msViewT1 = e.dur;
    msDrawViewer();
  }

  // The current selection with a quarter of its length on either side.
  function msZoomToFocus() {
    const r = msRows.find((x) => x.id === msFocusId) || msRows.find((x) => msPicked.has(x.id));
    const e = r && rowEntry(r);
    if (!e) return;
    setViewEntry(e, true);
    const pad = (r.t1 - r.t0) * 0.25;
    setView(r.t0 - pad, r.t1 + pad);
    msDrawViewer();
  }

  function attachViewerInput(cv) {
    const toX = (ev) => ev.clientX - cv.getBoundingClientRect().left;
    const toY = (ev) => ev.clientY - cv.getBoundingClientRect().top;
    const geom = () => {
      const W = cv.clientWidth || 800;
      return { L: 8, pw: W - 16 };
    };
    const toT = (x) => {
      const g = geom();
      return msViewT0 + ((x - g.L) / g.pw) * (msViewT1 - msViewT0);
    };
    const clampView = setView;
    cv.addEventListener("wheel", (ev) => {
      ev.preventDefault();
      const span = msViewT1 - msViewT0;
      if (ev.shiftKey || Math.abs(ev.deltaX) > Math.abs(ev.deltaY)) {
        const d = (ev.shiftKey ? ev.deltaY : ev.deltaX) || ev.deltaY;
        clampView(msViewT0 + (d > 0 ? 0.15 : -0.15) * span, msViewT1 + (d > 0 ? 0.15 : -0.15) * span);
      } else {
        msZoom(ev.deltaY > 0 ? 1.25 : 0.8, toT(toX(ev)));
        return;
      }
      msDrawViewer();
    }, { passive: false });
    // Drag: zoom to the dragged stretch of time. Alt-drag or middle-drag:
    // pan. A click without moving: pick the box under it.
    cv.addEventListener("pointerdown", (ev) => {
      const x0 = toX(ev);
      const y0 = toY(ev);
      const v0 = msViewT0,
        v1 = msViewT1;
      const pan = ev.altKey || ev.button === 1;
      if (ev.button === 1) ev.preventDefault();
      let moved = false;
      let x1 = x0;
      const onMove = (e2) => {
        x1 = toX(e2);
        const dx = x1 - x0;
        if (!moved && Math.abs(dx) > 3) moved = true;
        if (!moved) return;
        if (pan) {
          const dt = (dx / geom().pw) * (v1 - v0);
          clampView(v0 - dt, v1 - dt);
          msDrawViewer();
          return;
        }
        msDrawViewer();
        const g = geom();
        const a = Math.max(g.L, Math.min(x0, x1)),
          b = Math.min(g.L + g.pw, Math.max(x0, x1));
        const ctx = cv.getContext && cv.getContext("2d");
        if (ctx) {
          ctx.fillStyle = "rgba(45,108,223,0.15)";
          ctx.strokeStyle = "#2d6cdf";
          ctx.fillRect(a, 0, b - a, cv.clientHeight || 170);
          ctx.strokeRect(a + 0.5, 0.5, Math.max(0, b - a - 1), (cv.clientHeight || 170) - 1);
        }
      };
      const onUp = () => {
        document.removeEventListener("pointermove", onMove);
        document.removeEventListener("pointerup", onUp);
        if (moved && !pan) {
          const ta = toT(Math.min(x0, x1)),
            tb = toT(Math.max(x0, x1));
          setView(Math.max(v0, ta), Math.min(v1, tb));
          msDrawViewer();
        }
        if (moved) return;
        // a click: pick the box under it (the shortest, if they overlap)
        // On the label track: the bar under the pointer.
        const bar = msViewBoxes.find((b) => x0 >= b.x0 - 1 && x0 <= b.x1 + 1 && y0 >= b.y0 && y0 <= b.y1);
        if (bar) return msPick(bar.id, ev, { fromViewer: true });
        // On the waveform: the selections there, included ones first,
        // shortest first; clicking again steps to the next overlapping one.
        const trackY = msViewBoxes.length ? Math.min(...msViewBoxes.map((b) => b.y0)) : Infinity;
        if (y0 >= trackY - 2) return;
        const rowsById = new Map(msRows.map((r) => [r.id, r]));
        const hits = msViewSpans
          .filter((b) => x0 >= b.x0 - 1 && x0 <= b.x1 + 1)
          .map((b) => rowsById.get(b.id))
          .filter(Boolean)
          .sort((p, q) => (q.on - p.on) || (p.t1 - p.t0) - (q.t1 - q.t0));
        if (!hits.length) return;
        const at = msPicked.has(msFocusId) ? hits.findIndex((r) => r.id === msFocusId) : -1;
        const next = at >= 0 && hits.length > 1 && !(ev.shiftKey || ev.ctrlKey || ev.metaKey) ? hits[(at + 1) % hits.length] : hits[0];
        msPick(next.id, ev, { fromViewer: true, keep: at >= 0 && hits.length > 1 });
      };
      document.addEventListener("pointermove", onMove);
      document.addEventListener("pointerup", onUp);
      cv.focus();
    });
    cv.addEventListener("dblclick", () => msZoomFit());
    // Tooltip: which selection a bar is, and where it comes from.
    cv.addEventListener("mousemove", (ev) => {
      const x = toX(ev),
        y = toY(ev);
      const b = msViewBoxes.find((q) => x >= q.x0 - 1 && x <= q.x1 + 1 && y >= q.y0 && y <= q.y1);
      const r = b && msRows.find((q) => q.id === b.id);
      cv.title = r
        ? `${labelOf(r)}${r.on ? "" : " (left out)"}
${tableOf(r.tableId)?.name || ""}
${r.t0.toFixed(3)}–${r.t1.toFixed(3)} s (${((r.t1 - r.t0) * 1000).toFixed(0)} ms)`
        : "";
    });
    cv.addEventListener("keydown", msViewerKey);
  }

  // Keys while the viewer or the selections list has the focus (never while
  // typing in a field).
  function msViewerKey(ev) {
    const tag = (ev.target && ev.target.tagName) || "";
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(tag) && ev.target.type !== "checkbox") return;
    if (ev.key === "ArrowRight" || ev.key === "ArrowDown") {
      msStep(1);
      ev.preventDefault();
    } else if (ev.key === "ArrowLeft" || ev.key === "ArrowUp") {
      msStep(-1);
      ev.preventDefault();
    } else if (ev.key === " ") {
      msPlayFocus();
      ev.preventDefault();
    } else if (ev.key === "+" || ev.key === "=") {
      msZoom(1 / 1.6);
      ev.preventDefault();
    } else if (ev.key === "-" || ev.key === "_") {
      msZoom(1.6);
      ev.preventDefault();
    } else if (ev.key === "z" || ev.key === "Z") {
      msZoomToFocus();
      ev.preventDefault();
    } else if (ev.key === "f" || ev.key === "F") {
      msZoomFit();
      ev.preventDefault();
    } else if (ev.key === "u" || ev.key === "U") {
      msAssistNext();
      ev.preventDefault();
    } else if (/^[1-9]$/.test(ev.key) && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      const label = classOrder()[parseInt(ev.key, 10) - 1];
      if (label == null || !msPicked.size) return;
      const single = msPicked.size === 1;
      msRows.forEach((r) => {
        if (msPicked.has(r.id)) {
          r.label = label === UNLABELLED ? "" : label;
          r.edited = true;
          r.assist = null;
        }
      });
      ev.preventDefault();
      msRecompute().then(() => single && msStep(1));
    }
  }

  // Move the pick to the previous/next selection in table order.
  function msStep(dir) {
    const ids = liveRows().map((r) => r.id);
    if (!ids.length) return;
    let i = ids.indexOf(msFocusId);
    i = i < 0 ? (dir > 0 ? 0 : ids.length - 1) : Math.max(0, Math.min(ids.length - 1, i + dir));
    msPick(ids[i], {}, { fromViewer: true });
  }

  function msPlayFocus() {
    const r = msRows.find((x) => x.id === msFocusId) || msRows.find((x) => msPicked.has(x.id));
    const e = r && rowEntry(r);
    if (!e) return;
    try {
      if (msAudio && msAudio.src) msAudio.src.stop();
    } catch (err) {}
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!msAudio) msAudio = { ctx: new AC() };
    const i0 = Math.max(0, Math.floor(r.t0 * e.rate));
    const i1 = Math.min(e.samples.length, Math.ceil(r.t1 * e.rate));
    if (i1 - i0 < 2) return;
    const buf = msAudio.ctx.createBuffer(1, i1 - i0, e.rate);
    const pk = entryPeak(e);
    const ch = buf.getChannelData(0);
    for (let i = i0; i < i1; i++) ch[i - i0] = e.samples[i] / pk * 0.9;
    const src = msAudio.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(msAudio.ctx.destination);
    if (msAudio.ctx.state === "suspended") msAudio.ctx.resume();
    src.start();
    msAudio.src = src;
  }

  function msPickAll(on) {
    msPicked.clear();
    if (on) liveRows().forEach((r) => msPicked.add(r.id));
    msRenderRows();
    msUpdateTablesUi();
  }

  function msLabelPicked() {
    if (!msPicked.size) return;
    const label = ($("msBulkLabel").value || "").trim();
    msRows.forEach((r) => {
      if (msPicked.has(r.id)) {
        r.label = label;
        r.edited = true;
        r.assist = null;
      }
    });
    msRecompute();
  }

  function msIncludePicked(on) {
    msRows.forEach((r) => msPicked.has(r.id) && (r.on = on));
    msRecompute();
  }

  function msUpdateTablesUi() {
    const has = msClassSpecs.length > 0;
    ["btnMsExport"].forEach((id) => {
      const b = $(id);
      if (b) b.disabled = !has;
    });
    const set = (id, dis) => {
      const b = $(id);
      if (b) b.disabled = dis;
    };
    set("btnMsTableOut", !msRows.length);
    set("btnMsTablesClear", !msTables.length);
    ["btnMsBulkLabel", "btnMsInclPicked", "btnMsExclPicked"].forEach((id) => set(id, !msPicked.size));
    const pc = $("msPickedInfo");
    if (pc) pc.textContent = msPicked.size ? `${msPicked.size} picked` : "";
    msRenderClasses();
  }

  function msOnModeChange() {
    msMode = $("msMode").value;
    const t = msMode === "tables";
    const show = (id, on) => {
      const e = $(id);
      if (e) e.style.display = on ? "" : "none";
    };
    show("msPanelWave", !t);
    // Back in brush mode: catch up with the active recording.
    if (!t) setTimeout(msRenderLibPicker, 0);
    show("msPanelBrush", !t);
    show("msPanelTables", t);
    show("msPanelClasses", t);
    show("msPanelRows", t);
    show("msSdRow", true);
    show("msUnitsRow", t);
    show("msDiffPairedRow", t);
    show("msPanelAssist", t);
    show("msClassStyleRow", true);
    show("msFigWaveRow", t);
    show("msOscLegendRow", !t);
    show("btnMsTableOut", t);
    msDrawViewer();
    if (t) {
      renderLabelColSelect();
      msRecompute();
    } else {
      msUpdateUi();
      msDraw();
    }
  }

  // ── Drawing the class spectra ──
  // ── Waveform panel of the class figure ──
  // The recording and time range shown in the selection viewer, drawn as in
  // brush mode: the oscillogram (or envelope) scaled to -1..1, recoloured in
  // the class colour where included selections lie, with a compact label
  // track and a time axis. Exported with the figure.
  const FIG_OSC_H = 150;
  const FIG_LANE_H = 14;

  function figWaveLayout(y0) {
    if (!$("msFigWave")?.checked) return null;
    const e = viewEntry();
    if (!e) return null;
    const t0 = msViewT0,
      t1 = Math.max(msViewT0 + 1e-4, msViewT1);
    const rows = liveRows()
      .filter((r) => r.on && rowEntry(r) === e && r.t1 > t0 && r.t0 < t1)
      .sort((a, b) => a.t0 - b.t0 || a.t1 - b.t1);
    // The label track: one row per table (included selections only), the
    // selections of a table drawn in time order, so one that overlaps the
    // previous lies on top of it.
    const lane = new Map();
    const tids = [];
    rows.forEach((r) => {
      if (!tids.includes(r.tableId)) tids.push(r.tableId);
    });
    tids.sort((a, b) => msTables.findIndex((t) => t.id === a) - msTables.findIndex((t) => t.id === b));
    rows.forEach((r) => lane.set(r.id, tids.indexOf(r.tableId)));
    const nLanes = Math.max(1, Math.min(6, tids.length));
    const oscTop = y0 + 22; // room for the recording name
    const trackTop = oscTop + FIG_OSC_H + 4;
    const axisTop = trackTop + nLanes * FIG_LANE_H + 2;
    return { e, t0, t1, rows, lane, nLanes, y0, oscTop, trackTop, axisTop, bottom: axisTop + 40 };
  }

  function drawFigWave(svg, wf, L, pw) {
    const { e, t0, t1, rows, lane, nLanes, y0, oscTop, trackTop, axisTop } = wf;
    const tX = (t) => L + ((t - t0) / (t1 - t0)) * pw;
    const full = t0 <= 1e-6 && t1 >= e.dur - 1e-6;
    svg.appendChild(svgEl("text", { x: L, y: y0 + 14, "font-size": 12, fill: "#222" },
      e.name.replace(/\.[^/.]+$/, "") + (full ? "" : `  (${t0.toFixed(3)}–${t1.toFixed(3)} s)`)));
    const env = msViewStyle === "env";
    const a = e.samples;
    const pk = entryPeak(e);
    const nBins = Math.max(1, Math.floor(pw));
    const i0 = Math.max(0, Math.floor(t0 * e.rate));
    const i1 = Math.min(a.length, Math.ceil(t1 * e.rate));
    const n = Math.max(1, i1 - i0);
    const aY = env
      ? (v) => oscTop + FIG_OSC_H * (1 - v / 1.1) // 0..1.1
      : (v) => oscTop + FIG_OSC_H * (1 - (v + 1.2) / 2.4); // -1.2..1.2, as brush mode
    // colour of each column: the selection covering it that starts last
    // (the one drawn on top in the label track)
    const colorAt = (t) => {
      let r = null;
      for (const q of rows) if (q.t0 <= t && q.t1 >= t) r = q;
      return r ? colorOf(labelOf(r)) : "#000";
    };
    const paths = {};
    for (let c = 0; c < nBins; c++) {
      const s0 = i0 + Math.floor((c * n) / nBins);
      const s1 = Math.max(s0 + 1, i0 + Math.floor(((c + 1) * n) / nBins));
      let lo = Infinity,
        hi = -Infinity,
        m = 0;
      for (let i = s0; i < s1 && i < a.length; i++) {
        const v = a[i] / pk;
        if (v < lo) lo = v;
        if (v > hi) hi = v;
        if (Math.abs(v) > m) m = Math.abs(v);
      }
      if (!isFinite(lo)) continue;
      const x = (L + c + 0.5).toFixed(1);
      const col = colorAt(t0 + ((c + 0.5) / nBins) * (t1 - t0));
      paths[col] = (paths[col] || "") + (env
        ? `M${x},${aY(0).toFixed(1)}L${x},${aY(m).toFixed(1)}`
        : `M${x},${aY(lo).toFixed(1)}L${x},${(aY(hi) - 0.5).toFixed(1)}`);
    }
    Object.keys(paths).forEach((col) =>
      svg.appendChild(svgEl("path", { d: paths[col], stroke: col, "stroke-width": 1, fill: "none" })),
    );
    // y axis
    svg.appendChild(svgEl("line", { x1: L, y1: oscTop, x2: L, y2: oscTop + FIG_OSC_H, stroke: "#000" }));
    (env ? [0, 0.5, 1] : [-1, 0, 1]).forEach((v) => {
      const y = aY(v);
      svg.appendChild(svgEl("line", { x1: L - 4, y1: y, x2: L, y2: y, stroke: "#000" }));
      svg.appendChild(svgEl("text", { x: L - 7, y: y + 4, "text-anchor": "end", "font-size": 11, fill: "#222" }, String(v)));
    });
    svg.appendChild(svgEl("text", { x: 14, y: oscTop + FIG_OSC_H / 2, "text-anchor": "middle", "font-size": 12, fill: "#222", transform: `rotate(-90 14 ${oscTop + FIG_OSC_H / 2})` }, "Amplitude"));
    // label track
    rows.forEach((r) => {
      const k = lane.get(r.id);
      if (k >= nLanes) return;
      const x0 = Math.max(L, tX(r.t0)),
        x1 = Math.min(L + pw, tX(r.t1));
      const y = trackTop + k * FIG_LANE_H;
      const col = colorOf(labelOf(r));
      svg.appendChild(svgEl("rect", { x: x0.toFixed(1), y, width: Math.max(1, x1 - x0).toFixed(1), height: FIG_LANE_H - 2, fill: col }));
      const text = labelOf(r);
      if (x1 - x0 > text.length * 5.6 + 6)
        svg.appendChild(svgEl("text", { x: (x0 + 3).toFixed(1), y: y + FIG_LANE_H - 5, "font-size": 9.5, fill: "#fff" }, text));
    });
    // time axis
    svg.appendChild(svgEl("line", { x1: L, y1: axisTop, x2: L + pw, y2: axisTop, stroke: "#000" }));
    niceTicks(t0, t1, 8).forEach((t) => {
      const x = tX(t);
      if (x < L - 1 || x > L + pw + 1) return;
      svg.appendChild(svgEl("line", { x1: x, y1: axisTop, x2: x, y2: axisTop + 4, stroke: "#000" }));
      svg.appendChild(svgEl("text", { x, y: axisTop + 16, "text-anchor": "middle", "font-size": 11, fill: "#222" }, fmtTick(t)));
    });
    svg.appendChild(svgEl("text", { x: L + pw / 2, y: axisTop + 32, "text-anchor": "middle", "font-size": 12, fill: "#222" }, "Time (s)"));
  }

  function msDrawClasses() {
    const wrap = $("msFigure");
    if (!wrap) return;
    wrap.innerHTML = "";
    msSvgEl = null;
    classStats();
    if (!msClassSpecs.length) {
      const msg = !msTables.length
        ? "Import one or more selection tables on the left (Raven .txt, CSV or Excel, with begin and end times)."
        : !libList().length
          ? "Load the recordings the tables refer to (Loaded Audio)."
          : "No included selection is matched to a loaded recording. See the Selection tables panel.";
      wrap.appendChild(el("div", "color:#666;font-size:12px;padding:20px", msg));
      return;
    }
    const W = Math.max(620, wrap.clientWidth - 8);
    const L = 64,
      R = 22;
    const pw = W - L - R;
    const title = ($("msTitle")?.value || "").trim();
    const titleH = title ? 34 : 12;
    const alpha = Math.max(0.05, Math.min(1, num("msAlpha", 0.9)));
    const showSd = !!$("msSd")?.checked;

    // Legend: one entry per class, wrapping onto more lines when needed.
    const items = msPlotSpecs.map((c) => ({ c, text: `${c.label} (${nText(c)})` }));
    const lines = [[]];
    let used = 0;
    items.forEach((it) => {
      it.w = 30 + it.text.length * 6.4;
      if (used + it.w > pw && lines[lines.length - 1].length) {
        lines.push([]);
        used = 0;
      }
      lines[lines.length - 1].push(it);
      used += it.w;
    });
    // Optional waveform panel: the viewer's recording and time range.
    const wf = figWaveLayout(titleH);
    const legendTop = (wf ? wf.bottom : titleH) + 8;
    const specTop = legendTop + lines.length * 18 + 8,
      specH = 380;
    const H = specTop + specH + 52;

    const svg = svgEl("svg", {
      xmlns: NS,
      viewBox: `0 0 ${W} ${H}`,
      width: W,
      height: H,
      style: "background:#fff;display:block",
      "font-family": "Arial,sans-serif",
    });
    svg.appendChild(svgEl("rect", { x: 0, y: 0, width: W, height: H, fill: "#fff" }));
    if (title)
      svg.appendChild(mdTitle({ x: L, y: 22, "font-size": 17, fill: "#111", "font-weight": 600 }, title));
    if (wf) drawFigWave(svg, wf, L, pw);

    const grid = msPlotSpecs[0].freqs;
    const [f0, f1] = freqRange(grid[grid.length - 1]);
    const ys = yScale();
    let top = ys.db ? -Infinity : 1;
    msPlotSpecs.forEach((c) => {
      for (let b = 0; b < grid.length; b++) {
        if (grid[b] < f0 || grid[b] > f1) continue;
        const v = ys.T(c.amp[b] + (showSd ? c.sd[b] : 0));
        if (v > top) top = v;
      }
    });
    const yLo = ys.lo;
    const yMax = ys.db ? Math.max(0, top) + 3 : top * 1.05;
    const fX = (f) => L + ((f - f0) / (f1 - f0)) * pw;
    const sY = (a) => specTop + specH * (1 - (a - yLo) / (yMax - yLo));

    // Polyline through the in-range bins; NaN (no recording reaches that
    // frequency) breaks the line.
    const segments = (vals) => {
      const segs = [];
      let cur = null;
      for (let b = 0; b < grid.length; b++) {
        const f = grid[b];
        if (f < f0 || f > f1) continue;
        const v = vals(b);
        if (!isFinite(v)) {
          cur = null;
          continue;
        }
        if (!cur) segs.push((cur = []));
        cur.push([fX(f), sY(Math.max(yLo, ys.T(v)))]);
      }
      return segs;
    };
    const pts = (seg) => seg.map((p) => p[0].toFixed(1) + "," + p[1].toFixed(1)).join("L");

    const GRm = gridRead("msGrid");
    if (GRm && GRm.on) {
      const dash = GRm.dash.map((v) => v * Math.max(1, GRm.width)).join(" ");
      const gl = (x1, y1, x2, y2) =>
        svg.appendChild(svgEl("line", { x1, y1, x2, y2, stroke: GRm.color || "#bbbbbb", "stroke-width": GRm.width, "stroke-dasharray": dash }));
      niceTicks(f0, f1, 10).forEach((f) => gl(fX(f), specTop, fX(f), specTop + specH));
      niceTicks(yLo, yMax, 5).forEach((a) => gl(L, sY(a), L + pw, sY(a)));
    }

    // Each class drawn whole (band or fill, then its line) before the next,
    // so overlapping classes stack the same way everywhere. "Lines" draws no
    // fill under the mean, which reads best with several classes.
    const filled = ($("msClassStyle")?.value || "lines") === "fill";
    const base = sY(yLo).toFixed(1);
    msPlotSpecs.forEach((c) => {
      if (showSd) {
        const up = segments((b) => c.amp[b] + c.sd[b]);
        const dn = segments((b) => c.amp[b] - c.sd[b]);
        up.forEach((seg, i) => {
          const low = dn[i];
          if (!low) return;
          svg.appendChild(svgEl("path", {
            d: "M" + pts(seg) + "L" + pts(low.slice().reverse()) + "Z",
            fill: c.color,
            "fill-opacity": alpha * 0.4,
            stroke: "none",
          }));
        });
      } else if (filled) {
        segments((b) => c.amp[b]).forEach((seg) => {
          svg.appendChild(svgEl("path", {
            d: `M${seg[0][0].toFixed(1)},${base}L` + pts(seg) + `L${seg[seg.length - 1][0].toFixed(1)},${base}Z`,
            fill: c.color,
            "fill-opacity": alpha,
            stroke: "none",
          }));
        });
      }
      segments((b) => c.amp[b]).forEach((seg) =>
        svg.appendChild(svgEl("path", { d: "M" + pts(seg), fill: "none", stroke: c.color, "stroke-width": filled ? 1 : 1.4, "stroke-opacity": filled ? 1 : Math.max(0.5, alpha) })),
      );
    });

    // Axes
    svg.appendChild(svgEl("line", { x1: L, y1: specTop + specH, x2: L + pw, y2: specTop + specH, stroke: "#000" }));
    svg.appendChild(svgEl("line", { x1: L, y1: specTop, x2: L, y2: specTop + specH, stroke: "#000" }));
    niceTicks(f0, f1, 10).forEach((f) => {
      const x = fX(f);
      svg.appendChild(svgEl("line", { x1: x, y1: specTop + specH, x2: x, y2: specTop + specH + 5, stroke: "#000" }));
      svg.appendChild(svgEl("text", { x, y: specTop + specH + 18, "text-anchor": "middle", "font-size": 11, fill: "#222" }, fmtTick(f)));
    });
    svg.appendChild(svgEl("text", { x: L + pw / 2, y: specTop + specH + 40, "text-anchor": "middle", "font-size": 12, fill: "#222" }, "Frequency (kHz)"));
    niceTicks(yLo, yMax, 5).forEach((a) => {
      const y = sY(a);
      svg.appendChild(svgEl("line", { x1: L - 4, y1: y, x2: L, y2: y, stroke: "#000" }));
      svg.appendChild(svgEl("text", { x: L - 7, y: y + 4, "text-anchor": "end", "font-size": 11, fill: "#222" }, fmtTick(a)));
    });
    svg.appendChild(svgEl("text", { x: 14, y: specTop + specH / 2, "text-anchor": "middle", "font-size": 12, fill: "#222", transform: `rotate(-90 14 ${specTop + specH / 2})` }, ys.label));

    // Legend, right-aligned line by line
    lines.forEach((line, li) => {
      const y = legendTop + li * 18 + 6;
      let lx = L + pw - line.reduce((s, it) => s + it.w, 0);
      line.forEach((it) => {
        if (filled || showSd)
          svg.appendChild(svgEl("rect", { x: lx, y: y - 5, width: 14, height: 10, fill: it.c.color, "fill-opacity": showSd ? alpha * 0.4 : alpha, stroke: it.c.color }));
        else svg.appendChild(svgEl("line", { x1: lx, y1: y, x2: lx + 14, y2: y, stroke: it.c.color, "stroke-width": 2.5 }));
        svg.appendChild(svgEl("text", { x: lx + 19, y: y + 4, "font-size": 11, fill: "#222" }, it.text));
        lx += it.w;
      });
    });

    const hoverRect = svgEl("rect", { x: L, y: specTop, width: pw, height: specH, fill: "transparent", class: "ms-ui" });
    svg.appendChild(hoverRect);
    wrap.appendChild(svg);
    msSvgEl = svg;
    msGeo = {
      L, pw, specTop, specH, f0, f1, yMax, fX, sY, T: ys.T,
      traces: msPlotSpecs.map((c) => ({ name: c.label, color: c.color, spec: c })),
    };
    attachHover(svg, hoverRect);
  }

  // ═══════════════════════════════════════════════════════════════════
  // DIFFERENCE PSD — group A against group B, bin by bin
  // A group is one or more labels (classes in table mode, brushed labels
  // otherwise). Each group's spectrum is the mean of its units' normalised
  // PSDs (as for the class spectra: units are recordings or selections).
  // In dB the difference is 10·log10(mean A / mean B), with an approximate
  // 95% interval from the delta method (SE of log mean ≈ SD / (√n · mean))
  // and Welch's degrees of freedom; in linear units it is mean A − mean B
  // (scaled so the higher of the two group means peaks at 1) with Welch's
  // t interval. In dB, a group more than the floor below the peak is raised
  // to the floor, and bins where both are are left blank.
  // A bin is coloured only where its interval excludes 0: in A's
  // colour where A is higher, in B's where B is. The interval is per bin, not
  // corrected for the many bins shown, and assumes independent units.
  // ═══════════════════════════════════════════════════════════════════
  let msDiffA = new Set();
  let msDiffB = new Set();
  let msDiffSvg = null;
  let msDiffRes = null;

  function lgamma(x) {
    const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
    let y = x,
      t = x + 5.5;
    t -= (x + 0.5) * Math.log(t);
    let ser = 1.000000000190015;
    for (let j = 0; j < 6; j++) ser += c[j] / ++y;
    return -t + Math.log((2.5066282746310005 * ser) / x);
  }
  function betacf(a, b, x) {
    const qab = a + b,
      qap = a + 1,
      qam = a - 1;
    let c = 1,
      d = 1 - (qab * x) / qap;
    if (Math.abs(d) < 1e-30) d = 1e-30;
    d = 1 / d;
    let h = d;
    for (let m = 1; m <= 200; m++) {
      const m2 = 2 * m;
      let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
      d = 1 + aa * d;
      if (Math.abs(d) < 1e-30) d = 1e-30;
      c = 1 + aa / c;
      if (Math.abs(c) < 1e-30) c = 1e-30;
      d = 1 / d;
      h *= d * c;
      aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
      d = 1 + aa * d;
      if (Math.abs(d) < 1e-30) d = 1e-30;
      c = 1 + aa / c;
      if (Math.abs(c) < 1e-30) c = 1e-30;
      d = 1 / d;
      const del = d * c;
      h *= del;
      if (Math.abs(del - 1) < 3e-12) break;
    }
    return h;
  }
  function ibeta(a, b, x) {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    const bt = Math.exp(lgamma(a + b) - lgamma(a) - lgamma(b) + a * Math.log(x) + b * Math.log(1 - x));
    return x < (a + 1) / (a + b + 2) ? (bt * betacf(a, b, x)) / a : 1 - (bt * betacf(b, a, 1 - x)) / b;
  }
  // Two-sided 97.5% quantile of Student's t, by bisection; cached per 0.1 df.
  const tCache = new Map();
  function tCrit(df) {
    const key = Math.round(Math.min(df, 1e4) * 10);
    if (tCache.has(key)) return tCache.get(key);
    const v = key / 10;
    let lo = 0,
      hi = 1000;
    for (let i = 0; i < 80; i++) {
      const t = (lo + hi) / 2;
      const p = ibeta(v / 2, 0.5, v / (v + t * t)); // two-sided p
      if (p > 0.05) lo = t;
      else hi = t;
    }
    const t = (lo + hi) / 2;
    tCache.set(key, t);
    return t;
  }

  // What the difference is computed from, in the current mode.
  function diffSource() {
    if (msMode === "tables") {
      if (!msGridF || !msUnits.length) return null;
      return {
        grid: msGridF,
        units: groupsOn() ? msUnits.map((u) => ({ ...u, label: groupOf(u.label) })) : msUnits,
        labels: msPlotSpecs.map((c) => c.label),
        color: colorOf,
        keyOf: unitKeyFn(),
        band: msNormBand,
      };
    }
    if (!msFull || !msSels.length) return null;
    const units = msSels.map((s) => ({ label: groupOf(s.name), rec: "wave", g: s.spec.psd, nyq: s.spec.nyq, k: 1 }));
    const grid = msFull.freqs;
    const [f0, f1] = freqRange(msRate / 2000);
    const band = normaliseUnits(units, grid, f0, f1, normMode());
    return {
      grid,
      units,
      labels: brushGroups().map((g) => g.name),
      color: brushColorOf,
      keyOf: null,
      band,
    };
  }

  // Keep the A and B sets to labels that exist; default to the first two.
  function syncDiffGroups(labels) {
    const have = new Set(labels);
    [msDiffA, msDiffB].forEach((set) => [...set].forEach((l) => !have.has(l) && set.delete(l)));
    if (!msDiffA.size && !msDiffB.size && labels.length >= 2) {
      msDiffA.add(labels[0]);
      msDiffB.add(labels[1]);
    }
  }

  function diffCompute(src, f0, f1) {
    const nb = src.grid.length;
    const ua = src.units.filter((u) => msDiffA.has(u.label));
    const ub = src.units.filter((u) => msDiffB.has(u.label));
    if (!ua.length || !ub.length) return null;
    const A = poolStats(ua, nb, src.keyOf);
    const B = poolStats(ub, nb, src.keyOf);
    const db = ($("msDiffScale")?.value || "db") === "db";
    const floorDb = Math.abs(num("msDiffFloor", 40));
    let ref = 0;
    for (let b = 0; b < nb; b++) {
      const f = src.grid[b];
      if (f < f0 || f > f1) continue;
      if (A.mean[b] > ref) ref = A.mean[b];
      if (B.mean[b] > ref) ref = B.mean[b];
    }
    if (!(ref > 0)) return null;
    const cut = ref * Math.pow(10, -floorDb / 10);
    const d = new Float64Array(nb).fill(NaN);
    const lo = new Float64Array(nb).fill(NaN);
    const hi = new Float64Array(nb).fill(NaN);
    const sig = new Int8Array(nb); // +1 A higher, −1 B higher, 0 not shown as different
    const masked = new Uint8Array(nb);
    const C = 10 / Math.LN10;
    let colA = src.color([...msDiffA][0]);
    let colB = src.color([...msDiffB][0]);
    if (colB === colA) colB = PALETTE.find((c) => c !== colA);
    const out = {
      grid: src.grid, d, lo, hi, sig, masked, db, floorDb,
      mA: A.mean.map((v) => v / ref),
      mB: B.mean.map((v) => v / ref),
      nA: A.cnt, nB: B.cnt,
      unitsA: A.nUnits, unitsB: B.nUnits,
      selA: ua.length, selB: ub.length,
      nameA: [...msDiffA].join(" + "),
      nameB: [...msDiffB].join(" + "),
      colA, colB,
      keyed: !!src.keyOf,
      word: src.keyOf ? unitWord() : "",
      band: src.band,
      paired: false,
      pairNote: "",
    };

    // Paired: A and B measured on the same recordings (or specimens). The
    // difference is taken within each one, from its own selections, and the
    // curve is the mean of those differences, with a one-sample t interval
    // over them: each animal is its own control, so differences between
    // animals (size, temperature, distance) do not widen the interval.
    if ($("msDiffPaired")?.checked && src.keyOf) {
      const byKey = (list) => {
        const m = new Map();
        list.forEach((u) => {
          const k = src.keyOf(u);
          if (!m.has(k)) m.set(k, []);
          m.get(k).push(u);
        });
        return m;
      };
      const kA = byKey(ua),
        kB = byKey(ub);
      const keys = [...kA.keys()].filter((k) => kB.has(k));
      const lone = kA.size + kB.size - 2 * keys.length;
      if (keys.length >= 2) {
        const pa = keys.map((k) => poolStats(kA.get(k), nb, null).mean);
        const pb = keys.map((k) => poolStats(kB.get(k), nb, null).mean);
        const cnt = new Uint32Array(nb);
        for (let b = 0; b < nb; b++) {
          let s = 0,
            sq = 0,
            n = 0,
            hid = 0;
          for (let i = 0; i < keys.length; i++) {
            const a = pa[i][b],
              x = pb[i][b];
            if (!isFinite(a) || !isFinite(x)) continue;
            let v;
            if (db) {
              if (a < cut && x < cut) {
                hid++;
                continue;
              }
              v = C * Math.log(Math.max(a, cut) / Math.max(x, cut));
            } else v = (a - x) / ref;
            s += v;
            sq += v * v;
            n++;
          }
          cnt[b] = n;
          if (!n) {
            if (hid) masked[b] = 1;
            continue;
          }
          const m = s / n;
          d[b] = m;
          if (n < 2) continue;
          const sd = Math.sqrt(Math.max(0, (sq - n * m * m) / (n - 1)));
          if (!(sd > 0)) continue;
          const h = (tCrit(n - 1) * sd) / Math.sqrt(n);
          lo[b] = m - h;
          hi[b] = m + h;
          sig[b] = lo[b] > 0 ? 1 : hi[b] < 0 ? -1 : 0;
        }
        out.paired = true;
        out.pairs = keys.length;
        out.nA = out.nB = cnt;
        if (lone) out.pairNote = `${lone} ${out.word} with only one of the groups left out.`;
        return out;
      }
      out.pairNote = `Not paired: fewer than 2 ${out.word} have both groups.`;
    }

    for (let b = 0; b < nb; b++) {
      const nA = A.cnt[b],
        nB = B.cnt[b];
      const mA = A.mean[b],
        mB = B.mean[b];
      if (!nA || !nB || !isFinite(mA) || !isFinite(mB)) continue;
      let vA, vB;
      if (db) {
        if (mA < cut && mB < cut) {
          masked[b] = 1;
          continue;
        }
        // A group below the floor is raised to it: its true level there is
        // lost in background noise, so the difference stays within ±floor.
        const a = Math.max(mA, cut),
          bb = Math.max(mB, cut);
        d[b] = C * Math.log(a / bb);
        vA = mA < cut ? 0 : (C * C * A.sd[b] * A.sd[b]) / (nA * a * a);
        vB = mB < cut ? 0 : (C * C * B.sd[b] * B.sd[b]) / (nB * bb * bb);
      } else {
        d[b] = (mA - mB) / ref;
        vA = (A.sd[b] * A.sd[b]) / (nA * ref * ref);
        vB = (B.sd[b] * B.sd[b]) / (nB * ref * ref);
      }
      if (nA < 2 || nB < 2 || !(vA + vB > 0)) continue;
      const dfW = ((vA + vB) * (vA + vB)) / ((vA * vA) / (nA - 1) + (vB * vB) / (nB - 1));
      const h = tCrit(dfW) * Math.sqrt(vA + vB);
      lo[b] = d[b] - h;
      hi[b] = d[b] + h;
      sig[b] = lo[b] > 0 ? 1 : hi[b] < 0 ? -1 : 0;
    }
    return out;
  }

  // ── The A / B pickers ──
  function renderDiffGroups(labels) {
    const box = $("msDiffGroups");
    if (!box) return;
    box.innerHTML = "";
    if (labels.length < 2) {
      box.appendChild(el("div", "color:var(--txt2);font-size:11px", "Needs at least two labels."));
      return;
    }
    const head = el("div", "display:flex;gap:4px;font-size:10px;color:var(--txt3)");
    head.appendChild(el("span", "flex:1", "Label"));
    head.appendChild(el("span", "width:18px;text-align:center", "A"));
    head.appendChild(el("span", "width:18px;text-align:center", "B"));
    box.appendChild(head);
    labels.forEach((label) => {
      const row = el("div", "display:flex;gap:4px;align-items:center;font-size:11px");
      const name = el("span", "flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap", label);
      name.title = label;
      row.appendChild(name);
      [
        [msDiffA, msDiffB],
        [msDiffB, msDiffA],
      ].forEach(([mine, other]) => {
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.style.cssText = "width:18px;margin:0";
        cb.checked = mine.has(label);
        cb.onchange = () => {
          if (cb.checked) {
            mine.add(label);
            other.delete(label);
          } else mine.delete(label);
          msDrawDiff();
        };
        row.appendChild(cb);
      });
      box.appendChild(row);
    });
  }

  function diffMessage(wrap, text) {
    wrap.appendChild(el("div", "color:#666;font-size:12px;padding:12px 20px", text));
  }

  function msDrawDiff() {
    const wrap = $("msDiffFigure");
    if (!wrap) return;
    wrap.innerHTML = "";
    msDiffSvg = null;
    msDiffRes = null;
    const on = !!$("msDiffOn")?.checked;
    const src = diffSource();
    const labels = src ? src.labels : [];
    syncDiffGroups(labels);
    renderDiffGroups(labels);
    wrap.style.display = on ? "" : "none";
    if (!on) return;
    if (!src || labels.length < 2) return diffMessage(wrap, "The difference needs selections with at least two labels.");
    if (!msDiffA.size || !msDiffB.size) return diffMessage(wrap, "Tick one or more labels as A and one or more as B (Difference PSD panel).");
    const [f0, f1] = freqRange(src.grid[src.grid.length - 1]);
    const R = diffCompute(src, f0, f1);
    if (!R) return diffMessage(wrap, "No power in the frequency range shown for these groups.");
    msDiffRes = R;

    const W = Math.max(620, wrap.clientWidth - 8);
    const L = 64,
      Rm = 22;
    const pw = W - L - Rm;
    const grid = R.grid;
    const unit = R.paired ? "pairs" : R.keyed ? R.word : "sel";
    const caption = diffCaption(R, f0);
    const capLines = wrapText(caption, pw, 5.4);
    const titleH = 34;
    const legendY = titleH + 8;
    const top = legendY + 16,
      ph = 260;
    const H = top + ph + 52 + capLines.length * 13;
    const svg = svgEl("svg", {
      xmlns: NS,
      viewBox: `0 0 ${W} ${H}`,
      width: W,
      height: H,
      style: "background:#fff;display:block;margin-top:14px",
      "font-family": "Arial,sans-serif",
    });
    svg.appendChild(svgEl("rect", { x: 0, y: 0, width: W, height: H, fill: "#fff" }));
    svg.appendChild(svgEl("text", { x: L, y: 22, "font-size": 15, fill: "#111", "font-weight": 600 }, `Difference PSD: ${R.nameA} − ${R.nameB}`));

    // y range: symmetric about 0, from the difference and (within reason)
    // its interval.
    let mD = 0,
      mC = 0;
    for (let b = 0; b < grid.length; b++) {
      if (grid[b] < f0 || grid[b] > f1 || !isFinite(R.d[b])) continue;
      mD = Math.max(mD, Math.abs(R.d[b]));
      if (isFinite(R.lo[b])) mC = Math.max(mC, Math.abs(R.lo[b]), Math.abs(R.hi[b]));
    }
    let m = Math.max(mD * 1.15, Math.min(mC, mD * 3));
    m = Math.max(m, R.db ? 1 : 0.05);
    const fX = (f) => L + ((f - f0) / (f1 - f0)) * pw;
    const yP = (v) => top + ph * (1 - (Math.max(-m, Math.min(m, v)) + m) / (2 * m));

    const GRm = gridRead("msGrid");
    if (GRm && GRm.on) {
      const dash = GRm.dash.map((v) => v * Math.max(1, GRm.width)).join(" ");
      const gl = (x1, y1, x2, y2) =>
        svg.appendChild(svgEl("line", { x1, y1, x2, y2, stroke: GRm.color || "#bbbbbb", "stroke-width": GRm.width, "stroke-dasharray": dash }));
      niceTicks(f0, f1, 10).forEach((f) => gl(fX(f), top, fX(f), top + ph));
      niceTicks(-m, m, 6).forEach((a) => gl(L, yP(a), L + pw, yP(a)));
    }

    const inRange = (b) => grid[b] >= f0 && grid[b] <= f1;
    // Runs of consecutive in-range bins where pred(b) holds.
    const runs = (pred) => {
      const out = [];
      let cur = null;
      for (let b = 0; b < grid.length; b++) {
        if (inRange(b) && pred(b)) {
          if (!cur) out.push((cur = []));
          cur.push(b);
        } else cur = null;
      }
      return out;
    };
    const P = (x, y) => x.toFixed(1) + "," + y.toFixed(1);
    // Interval band
    runs((b) => isFinite(R.lo[b])).forEach((run) => {
      const up = run.map((b) => P(fX(grid[b]), yP(R.hi[b])));
      const dn = run.slice().reverse().map((b) => P(fX(grid[b]), yP(R.lo[b])));
      svg.appendChild(svgEl("path", { d: "M" + up.join("L") + "L" + dn.join("L") + "Z", fill: "#000", "fill-opacity": 0.1, stroke: "none" }));
    });
    // Where the groups differ: filled from 0 to the difference
    const z = yP(0);
    [
      [1, R.colA],
      [-1, R.colB],
    ].forEach(([s, col]) =>
      runs((b) => R.sig[b] === s).forEach((run) => {
        const pts = run.map((b) => P(fX(grid[b]), yP(R.d[b])));
        const x0 = fX(grid[run[0]]),
          x1 = fX(grid[run[run.length - 1]]);
        svg.appendChild(svgEl("path", { d: `M${P(x0, z)}L` + pts.join("L") + `L${P(x1, z)}Z`, fill: col, "fill-opacity": 0.85, stroke: col, "stroke-width": 0.8 }));
      }),
    );
    // Zero line, then the difference
    svg.appendChild(svgEl("line", { x1: L, y1: z, x2: L + pw, y2: z, stroke: "#000", "stroke-width": 1 }));
    runs((b) => isFinite(R.d[b])).forEach((run) =>
      svg.appendChild(svgEl("path", { d: "M" + run.map((b) => P(fX(grid[b]), yP(R.d[b]))).join("L"), fill: "none", stroke: "#444", "stroke-width": 1.1 })),
    );

    // Axes
    svg.appendChild(svgEl("line", { x1: L, y1: top + ph, x2: L + pw, y2: top + ph, stroke: "#000" }));
    svg.appendChild(svgEl("line", { x1: L, y1: top, x2: L, y2: top + ph, stroke: "#000" }));
    niceTicks(f0, f1, 10).forEach((f) => {
      const x = fX(f);
      svg.appendChild(svgEl("line", { x1: x, y1: top + ph, x2: x, y2: top + ph + 5, stroke: "#000" }));
      svg.appendChild(svgEl("text", { x, y: top + ph + 18, "text-anchor": "middle", "font-size": 11, fill: "#222" }, fmtTick(f)));
    });
    svg.appendChild(svgEl("text", { x: L + pw / 2, y: top + ph + 38, "text-anchor": "middle", "font-size": 12, fill: "#222" }, "Frequency (kHz)"));
    niceTicks(-m, m, 6).forEach((a) => {
      const y = yP(a);
      svg.appendChild(svgEl("line", { x1: L - 4, y1: y, x2: L, y2: y, stroke: "#000" }));
      svg.appendChild(svgEl("text", { x: L - 7, y: y + 4, "text-anchor": "end", "font-size": 11, fill: "#222" }, fmtTick(a)));
    });
    const yl = R.db ? "A − B (dB)" : "A − B (relative power)";
    svg.appendChild(svgEl("text", { x: 14, y: top + ph / 2, "text-anchor": "middle", "font-size": 12, fill: "#222", transform: `rotate(-90 14 ${top + ph / 2})` }, yl));
    capLines.forEach((t, i) =>
      svg.appendChild(svgEl("text", { x: L, y: top + ph + 56 + i * 13, "font-size": 10, fill: "#555" }, t)),
    );

    // Legend, right-aligned
    const nTxt = (units, sel) => (R.paired ? `${sel} sel` : R.keyed ? `${units} ${R.word}, ${sel} sel` : `n=${sel}`);
    const items = [
      { color: R.colA, alpha: 0.85, text: `A higher: ${R.nameA} (${nTxt(R.unitsA, R.selA)})` },
      { color: R.colB, alpha: 0.85, text: `B higher: ${R.nameB} (${nTxt(R.unitsB, R.selB)})` },
      { color: "#000", alpha: 0.1, text: R.paired ? `95% interval, paired (${R.pairs} ${R.word})` : "95% interval" },
    ];
    let lx = L + pw;
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      lx -= 30 + it.text.length * 6.1;
      svg.appendChild(svgEl("rect", { x: lx, y: legendY - 5, width: 14, height: 10, fill: it.color, "fill-opacity": it.alpha }));
      svg.appendChild(svgEl("text", { x: lx + 19, y: legendY + 4, "font-size": 11, fill: "#222" }, it.text));
    }

    const hover = svgEl("rect", { x: L, y: top, width: pw, height: ph, fill: "transparent", class: "ms-ui" });
    svg.appendChild(hover);
    wrap.appendChild(svg);
    msDiffSvg = svg;
    attachDiffHover(svg, hover, { L, pw, top, ph, f0, f1, R, unit });
  }

  function diffCaption(R, f0) {
    const avg = avgMode() === "median" ? "median" : "mean";
    const norm = normMode() === "peak" ? "a peak of 1" : "unit area";
    const band = R.band ? `${fmtTick(R.band[0])}–${fmtTick(R.band[1])} kHz` : "";
    const what = R.keyed ? `${R.word === "rec" ? "recordings" : R.word} (each the mean of its selections)` : "selections";
    let t =
      `Welch PSD (Hann, ${wl()} points, 50% overlap, ${avg} of windows), each selection normalised to ${norm} over ${band}; ` +
      `groups are the mean of their ${what}. ` +
      (R.paired
        ? (R.db
            ? `Paired: 10·log10(A / B) within each of ${R.pairs} ${R.word}, from its own selections; curve = their mean; shaded: 95% interval per bin (one-sample t, ${R.pairs - 1} df)`
            : `Paired: A − B within each of ${R.pairs} ${R.word}, as a share of the higher group peak; curve = their mean; shaded: 95% interval per bin (one-sample t, ${R.pairs - 1} df)`)
        : (R.db ? "Difference = 10·log10(mean A / mean B); " : "Difference = mean A − mean B, as a share of the higher group peak; ") +
          "shaded: approximate 95% interval per bin (Welch t)") +
      ", not corrected for the number of bins; coloured only where it excludes 0.";
    if (R.db) t += ` A group more than ${R.floorDb} dB below the peak is raised to that floor; bins where both are below it are left blank.`;
    if (R.pairNote) t += " " + R.pairNote;
    if (!R.keyed && msMode === "brush") t += " All selections come from one recording, so the interval reflects variation between selections only.";
    else if (!R.keyed) t += " Selections from the same recording are treated as independent, which makes the interval too narrow.";
    if (!R.paired && Math.min(R.unitsA, R.unitsB) < 2) t += " A group with fewer than 2 units has no interval, so nothing is coloured.";
    return t;
  }

  function wrapText(text, width, charW) {
    const max = Math.max(20, Math.floor(width / charW));
    const out = [];
    let line = "";
    text.split(" ").forEach((w) => {
      if (line && (line + " " + w).length > max) {
        out.push(line);
        line = w;
      } else line = line ? line + " " + w : w;
    });
    if (line) out.push(line);
    return out;
  }

  function attachDiffHover(svg, rect, geo) {
    let g = null;
    const clear = () => {
      if (g) g.remove();
      g = null;
    };
    rect.addEventListener("pointerleave", clear);
    rect.addEventListener("pointermove", (ev) => {
      const R = geo.R;
      const x = clientToSvgX(svg, ev.clientX);
      const f = geo.f0 + ((x - geo.L) / geo.pw) * (geo.f1 - geo.f0);
      const df = R.grid[1] - R.grid[0];
      const b = Math.max(0, Math.min(R.grid.length - 1, Math.round(f / df)));
      const fx = (v) => (isFinite(v) ? v.toFixed(R.db ? 1 : 3) : "–");
      const u = R.db ? " dB" : "";
      const rows = [
        `${R.grid[b].toFixed(2)} kHz`,
        R.masked[b] ? "below the floor" : `A − B: ${fx(R.d[b])}${u}`,
        `95%: ${fx(R.lo[b])} to ${fx(R.hi[b])}${u}`,
        R.paired ? `n: ${R.nA[b]} pairs` : `n: A ${R.nA[b]}, B ${R.nB[b]} ${geo.unit}`,
      ];
      clear();
      g = svgEl("g", { class: "ms-ui", "pointer-events": "none" });
      g.appendChild(svgEl("line", { x1: x, y1: geo.top, x2: x, y2: geo.top + geo.ph, stroke: "#888", "stroke-dasharray": "3 3" }));
      const bw = 170,
        bh = 8 + rows.length * 14;
      let bx = x + 10;
      if (bx + bw > geo.L + geo.pw) bx = x - 10 - bw;
      const by = geo.top + 8;
      g.appendChild(svgEl("rect", { x: bx, y: by, width: bw, height: bh, fill: "#fff", stroke: "#999", rx: 3 }));
      rows.forEach((t, i) =>
        g.appendChild(svgEl("text", { x: bx + 6, y: by + 15 + i * 14, "font-size": 11, fill: "#222", "font-weight": i ? 400 : 600 }, t)),
      );
      svg.appendChild(g);
    });
  }

  // ── Difference exports ──
  function diffBase() {
    const s = (t) => t.replace(/[^\w.-]+/g, "_");
    return `${baseName()}_diffpsd_${s(msDiffRes.nameA)}_vs_${s(msDiffRes.nameB)}`;
  }
  async function msExportDiffCsv() {
    const R = msDiffRes;
    if (!R) return;
    const f = (v, d) => (isFinite(v) ? v.toFixed(d) : "");
    const dc = R.db ? "diff_db" : "diff_rel";
    const nc = R.paired ? "n_pairs" : "n_A,n_B";
    let csv = `frequency_khz,${dc},ci95_low,ci95_high,differs,mean_A_rel,mean_B_rel,${nc}\n`;
    for (let b = 0; b < R.grid.length; b++) {
      csv +=
        [
          R.grid[b].toFixed(5),
          f(R.d[b], 4),
          f(R.lo[b], 4),
          f(R.hi[b], 4),
          R.sig[b] > 0 ? "A" : R.sig[b] < 0 ? "B" : "",
          f(R.mA[b], 6),
          f(R.mB[b], 6),
          ...(R.paired ? [R.nA[b]] : [R.nA[b], R.nB[b]]),
        ].join(",") + "\n";
    }
    await dlFile(diffBase() + ".csv", csv, "text/csv", { exactName: true });
  }

  // ═══════════════════════════════════════════════════════════════════
  // LABEL ASSISTANT — learns from the selections labelled so far
  // Every included selection is measured on its timing and amplitude
  // envelope only (never its spectrum: labels chosen from spectra would
  // make any spectral comparison of the classes circular). The features are
  // z-scored over all selections, and each unlabelled selection gets the
  // class whose k nearest examples (k ≤ 3) are closest on average.
  // Confidence = d(other) / (d(best) + d(other)), from 0.5 (a tie) to 1.
  // Below the threshold, or far from every example ("unlike any example":
  // more than 3× the typical distance between an example and its nearest
  // classmate), the selection stays unlabelled with the suggestion shown.
  // Leave-one-out on the examples estimates the accuracy.
  // Labels it sets are marked (r.assist.applied) and are not examples;
  // labelling a row by hand clears the mark and makes it one.
  // ═══════════════════════════════════════════════════════════════════
  const AS_FEATS = [
    { id: "dur", name: "Duration" },
    { id: "level", name: "Level" },
    { id: "rate", name: "Pulse rate" },
    { id: "modd", name: "Modulation depth" },
    { id: "peak", name: "Peak position" },
    { id: "cent", name: "Temporal centroid" },
    { id: "crest", name: "Envelope crest" },
    { id: "gapb", name: "Gap before" },
    { id: "gapa", name: "Gap after" },
  ];
  let msAssistInfo = null; // last run: { acc, nEx, perClass, eta, k, applied, unsure, novel }

  // Features of one selection that depend on it alone (cached).
  function rowFeat(r, e) {
    const key = `${e.id}|${e.samples.length}|${r.t0}|${r.t1}`;
    if (r.featKey === key) return r.feat;
    const i0 = Math.max(0, Math.floor(r.t0 * e.rate));
    const i1 = Math.min(e.samples.length, Math.ceil(r.t1 * e.rate));
    const f = { dur: Math.log10(Math.max(1e-4, r.t1 - r.t0)), rms: NaN, rate: NaN, modd: NaN, peak: NaN, cent: NaN, crest: NaN };
    // RMS envelope at about 4 kHz
    const blk = Math.max(1, Math.floor(e.rate / 4000));
    const envRate = e.rate / blk;
    const n = Math.floor((i1 - i0) / blk);
    if (n >= 4) {
      const env = new Float64Array(n);
      let ss = 0;
      for (let j = 0; j < n; j++) {
        let s = 0;
        const a = i0 + j * blk;
        for (let i = a; i < a + blk; i++) s += e.samples[i] * e.samples[i];
        ss += s;
        env[j] = Math.sqrt(s / blk);
      }
      f.rms = 10 * Math.log10(ss / (n * blk) + 1e-20);
      let m = 0,
        mx = 0,
        im = 0,
        e2 = 0,
        te2 = 0;
      for (let j = 0; j < n; j++) {
        m += env[j];
        if (env[j] > mx) {
          mx = env[j];
          im = j;
        }
        e2 += env[j] * env[j];
        te2 += j * env[j] * env[j];
      }
      m /= n;
      let v = 0;
      for (let j = 0; j < n; j++) v += (env[j] - m) * (env[j] - m);
      const sd = Math.sqrt(v / (n - 1));
      if (m > 0) {
        f.modd = sd / m;
        f.crest = 20 * Math.log10(mx / m);
        f.peak = im / (n - 1);
        f.cent = e2 > 0 ? te2 / e2 / (n - 1) : NaN;
      }
      // Pulse rate: the strongest envelope modulation, 2–500 Hz
      let N = 1024;
      while (N < 2 * n) N *= 2;
      const re = new Float32Array(N);
      const im2 = new Float32Array(N);
      for (let j = 0; j < n; j++) re[j] = (env[j] - m) * (0.5 - 0.5 * Math.cos((2 * Math.PI * j) / (n - 1)));
      fft(re, im2, N);
      const bLo = Math.ceil((2 * N) / envRate),
        bHi = Math.min(N / 2, Math.floor((500 * N) / envRate));
      let best = -1,
        bp = 0;
      for (let b = bLo; b <= bHi; b++) {
        const p = re[b] * re[b] + im2[b] * im2[b];
        if (p > bp) {
          bp = p;
          best = b;
        }
      }
      if (best > 0) f.rate = Math.log10((best * envRate) / N);
    }
    r.feat = f;
    r.featKey = key;
    return f;
  }

  const median = (a) => {
    const v = a.filter((x) => isFinite(x)).sort((x, y) => x - y);
    if (!v.length) return NaN;
    const h = v.length >> 1;
    return v.length % 2 ? v[h] : (v[h - 1] + v[h]) / 2;
  };

  // The full feature vector of each row, with the features that depend on
  // its neighbours: level relative to the loud selections of the same
  // recording (their 90th percentile, so distance and gain drop out, and the
  // reference does not move with the mix of classes as long as the loudest
  // class makes up a tenth of the selections), and the gaps to the previous
  // and next selection of the same table and recording.
  function assistFeatures(rows) {
    const byRec = new Map();
    const out = new Map();
    rows.forEach((r) => {
      const e = rowEntry(r);
      const f = rowFeat(r, e);
      out.set(r.id, { ...f, level: NaN, gapb: NaN, gapa: NaN });
      const k = e.id;
      if (!byRec.has(k)) byRec.set(k, []);
      byRec.get(k).push(r);
    });
    byRec.forEach((list) => {
      const lv = list.map((r) => out.get(r.id).rms).filter((x) => isFinite(x)).sort((a, b) => a - b);
      const ref = lv.length ? lv[Math.min(lv.length - 1, Math.floor(0.9 * (lv.length - 1) + 0.5))] : NaN;
      list.forEach((r) => (out.get(r.id).level = out.get(r.id).rms - ref));
      const byTable = new Map();
      list.forEach((r) => {
        if (!byTable.has(r.tableId)) byTable.set(r.tableId, []);
        byTable.get(r.tableId).push(r);
      });
      byTable.forEach((tl) => {
        tl.sort((a, b) => a.t0 - b.t0);
        tl.forEach((r, i) => {
          const o = out.get(r.id);
          if (i > 0) o.gapb = Math.log10(Math.max(0, r.t0 - tl[i - 1].t1) + 0.001);
          if (i < tl.length - 1) o.gapa = Math.log10(Math.max(0, tl[i + 1].t0 - r.t1) + 0.001);
        });
      });
    });
    return out;
  }

  function assistFeatOn() {
    return AS_FEATS.filter((f) => $("asF_" + f.id)?.checked !== false);
  }

  function msAssistRun() {
    const box = $("msAssistOut");
    const say = (html) => box && (box.innerHTML = html);
    const rows = liveRows().filter((r) => r.on && !rowProblem(r, rowEntry(r)));
    const feats = assistFeatOn();
    if (!feats.length) return say("Tick at least one feature.");
    const isEx = (r) => (r.label || "").trim() && !(r.assist && r.assist.applied);
    const ex = rows.filter(isEx);
    const tg = rows.filter((r) => !isEx(r));
    const counts = new Map();
    ex.forEach((r) => counts.set(r.label.trim(), (counts.get(r.label.trim()) || 0) + 1));
    const classes = [...counts.keys()];
    const minN = Math.min(...counts.values());
    if (classes.length < 2 || minN < 2)
      return say(
        "Label at least 2 selections (better 5–10) of each of at least 2 classes by hand first." +
          (classes.length ? `<br>Now: ${classes.map((c) => `${esc(c)} ${counts.get(c)}`).join(", ")}.` : ""),
      );
    if (!tg.length) return say("Every included selection is labelled by hand; there is nothing to suggest.");

    // Matrix: impute missing values with the median, z-score every column.
    const F = assistFeatures(rows);
    const cols = feats.map((f) => rows.map((r) => F.get(r.id)[f.id]));
    const keep = [];
    const Z = rows.map(() => []);
    cols.forEach((c, j) => {
      const med = median(c);
      const v = c.map((x) => (isFinite(x) ? x : med));
      const m = v.reduce((s, x) => s + x, 0) / v.length;
      const sd = Math.sqrt(v.reduce((s, x) => s + (x - m) * (x - m), 0) / Math.max(1, v.length - 1));
      if (!(sd > 1e-12) || !isFinite(med)) return;
      keep.push(feats[j]);
      v.forEach((x, i) => Z[i].push((x - m) / sd));
    });
    if (!keep.length) return say("The ticked features do not vary between these selections.");
    const idx = new Map(rows.map((r, i) => [r.id, i]));
    const exIdx = ex.map((r) => idx.get(r.id));
    const exLab = ex.map((r) => r.label.trim());
    // Feature weights: how well each feature separates the examples, as ω²
    // (the share of its variance between classes, corrected for chance and
    // set to 0 when negative): features that only add noise get no weight,
    // and a feature that separates perfectly gets 1, so several good ones
    // share the say. Computed without example `skip`, so that leave-one-out
    // stays honest.
    const nf = keep.length;
    const weightsWithout = (skip) => {
      const w = new Float64Array(nf);
      const use = exIdx.map((i, n) => n).filter((n) => n !== skip);
      const cls = classes.filter((c) => use.some((n) => exLab[n] === c));
      const N = use.length,
        K = cls.length;
      for (let j = 0; j < nf; j++) {
        const gm = use.reduce((s, n) => s + Z[exIdx[n]][j], 0) / N;
        let ssb = 0,
          ssw = 0;
        cls.forEach((c) => {
          const v = use.filter((n) => exLab[n] === c).map((n) => Z[exIdx[n]][j]);
          const m = v.reduce((s, x) => s + x, 0) / v.length;
          ssb += v.length * (m - gm) * (m - gm);
          v.forEach((x) => (ssw += (x - m) * (x - m)));
        });
        const msw = N > K ? ssw / (N - K) : 0;
        const sst = ssb + ssw;
        w[j] = K > 1 && sst + msw > 0 ? Math.max(0, (ssb - (K - 1) * msw) / (sst + msw)) : 0;
      }
      let sum = w.reduce((s, x) => s + x, 0);
      if (!(sum > 0)) {
        w.fill(1);
        sum = nf;
      }
      for (let j = 0; j < nf; j++) w[j] /= sum;
      return w;
    };
    const dist = (a, b, w) => {
      let s = 0;
      for (let j = 0; j < a.length; j++) s += w[j] * (a[j] - b[j]) * (a[j] - b[j]);
      return Math.sqrt(s);
    };
    const W = weightsWithout(-1);
    const k = Math.max(1, Math.min(3, minN - 1));
    // Mean distance to the k nearest examples of each class, leaving out
    // example `skip`; the best class and the confidence.
    const predict = (x, skip, w) => {
      const per = classes.map((c) => {
        const d = [];
        exIdx.forEach((i, n) => n !== skip && exLab[n] === c && d.push(dist(x, Z[i], w)));
        d.sort((a, b) => a - b);
        const kk = Math.min(k, d.length);
        return { c, d: d.slice(0, kk).reduce((s, v) => s + v, 0) / kk, d1: d[0] };
      });
      per.sort((a, b) => a.d - b.d);
      const [b1, b2] = per;
      return { label: b1.c, conf: b1.d + b2.d > 0 ? b2.d / (b1.d + b2.d) : 0.5, dBest: b1.d1 };
    };
    // Leave-one-out on the examples
    let right = 0;
    const perClass = new Map(classes.map((c) => [c, { n: 0, ok: 0 }]));
    const nn = [];
    exIdx.forEach((i, n) => {
      const p = predict(Z[i], n, weightsWithout(n));
      const pc = perClass.get(exLab[n]);
      pc.n++;
      if (p.label === exLab[n]) {
        right++;
        pc.ok++;
      }
      let dSame = Infinity;
      exIdx.forEach((j, m) => m !== n && exLab[m] === exLab[n] && (dSame = Math.min(dSame, dist(Z[i], Z[j], W))));
      nn.push(dSame);
    });
    const typical = median(nn);
    // How well each feature separates the example classes (η²).
    const eta = keep.map((f, j) => {
      const all = exIdx.map((i) => Z[i][j]);
      const gm = all.reduce((s, x) => s + x, 0) / all.length;
      let sst = 0,
        ssb = 0;
      all.forEach((x) => (sst += (x - gm) * (x - gm)));
      classes.forEach((c) => {
        const v = exIdx.filter((i, n) => exLab[n] === c).map((i) => Z[i][j]);
        const m = v.reduce((s, x) => s + x, 0) / v.length;
        ssb += v.length * (m - gm) * (m - gm);
      });
      return { name: f.name, eta: sst > 0 ? ssb / sst : 0, w: W[j] };
    });
    // Suggest
    const thr = Math.max(0.5, Math.min(1, num("msAssistThr", 0.7)));
    // Below 80% leave-one-out accuracy nothing is labelled: suggestions only.
    const trusted = right / ex.length >= 0.8;
    let applied = 0,
      unsure = 0,
      novel = 0;
    tg.forEach((r) => {
      const p = predict(Z[idx.get(r.id)], -1, W);
      const far = isFinite(typical) && typical > 0 && p.dBest > 3 * typical;
      const ok = trusted && p.conf >= thr && !far;
      r.assist = { label: p.label, conf: p.conf, applied: ok, novel: far };
      r.label = ok ? p.label : "";
      if (ok) applied++;
      else {
        unsure++;
        if (far) novel++;
      }
    });
    const exRecs = new Set(ex.map((r) => rowEntry(r).id)).size;
    const allRecs = new Set(rows.map((r) => rowEntry(r).id)).size;
    msAssistInfo = { trusted, exRecs, allRecs, acc: right / ex.length, nEx: ex.length, perClass, eta, k, applied, unsure, novel, thr };
    renderAssistInfo();
    msRecompute();
  }

  function esc(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  }

  function renderAssistInfo() {
    const box = $("msAssistOut");
    if (!box) return;
    const I = msAssistInfo;
    const btns = ["btnMsAssistNext", "btnMsAssistUndo"];
    const nUnsure = msRows.filter((r) => r.assist && !r.assist.applied && !(r.label || "").trim()).length;
    const nApplied = msRows.filter((r) => r.assist && r.assist.applied).length;
    if ($(btns[0])) $(btns[0]).disabled = !nUnsure;
    if ($(btns[1])) $(btns[1]).disabled = !(nUnsure || nApplied);
    if (!I) return;
    const pct = (x) => Math.round(x * 100) + "%";
    const acc = I.acc;
    const verdict = acc >= 0.95 ? "good" : acc >= 0.8 ? "check its labels" : "not reliable: label more examples or change the features";
    let h =
      `<div><b>Accuracy ${pct(acc)}</b> (leave-one-out on ${I.nEx} examples, k=${I.k}): ${verdict}.</div>` +
      `<div style="color:var(--txt3)">${[...I.perClass].map(([c, v]) => `${esc(c)} ${v.ok}/${v.n}`).join(" · ")}</div>` +
      (I.exRecs < Math.min(3, I.allRecs)
        ? `<div style="color:#d29922">⚠ The examples come from ${I.exRecs} of ${I.allRecs} recordings. Label a few in other recordings too: the accuracy above only covers recordings it has seen.</div>`
        : "") +
      (I.trusted
        ? ""
        : `<div style="color:#e5534b">Accuracy below 80%: nothing was labelled. The suggestions are shown in the list (?). Label more examples, change the features, or label by hand: if the classes differ mainly in spectrum, these features cannot tell them apart.</div>`) +
      `<div>Labelled <b>${I.applied}</b>; left for you: <b>${I.unsure}</b>` +
      (I.novel ? ` (${I.novel} unlike any example)` : "") +
      `.</div><div style="margin-top:4px;color:var(--txt3)">How well each feature separates the examples (η²):</div>`;
    I.eta
      .slice()
      .sort((a, b) => b.eta - a.eta)
      .forEach((f) => {
        h +=
          `<div style="display:flex;align-items:center;gap:4px"><span style="width:96px">${f.name}</span>` +
          `<span style="flex:1;height:7px;background:var(--bg3,#ddd);border-radius:2px;overflow:hidden">` +
          `<span style="display:block;height:100%;width:${Math.round(f.eta * 100)}%;background:var(--accent,#2d6cdf)"></span></span>` +
          `<span style="width:28px;text-align:right">${f.eta.toFixed(2)}</span></div>`;
      });
    box.innerHTML = h;
  }

  // Pick the next selection left unlabelled with a suggestion.
  function msAssistNext() {
    const ids = liveRows()
      .filter((r) => r.assist && !r.assist.applied && !(r.label || "").trim())
      .map((r) => r.id);
    if (!ids.length) return renderAssistInfo();
    const all = liveRows().map((r) => r.id);
    const at = all.indexOf(msFocusId);
    const next = ids.find((id) => all.indexOf(id) > at) ?? ids[0];
    msPick(next, {}, { fromViewer: true });
    $("msRowList")?.focus();
  }

  function msAssistUndo() {
    msRows.forEach((r) => {
      if (!r.assist) return;
      if (r.assist.applied) r.label = "";
      r.assist = null;
    });
    msAssistInfo = null;
    const box = $("msAssistOut");
    if (box) box.innerHTML = "";
    renderAssistInfo();
    msRecompute();
  }

  // ── Table-mode exports ──
  async function msExportClassCsv() {
    if (!msPlotSpecs.length) return;
    const safe = (s) => s.replace(/[^\w.-]+/g, "_");
    const cols = ["frequency_khz"];
    msPlotSpecs.forEach((c) => cols.push(`${safe(c.label)}_mean`, `${safe(c.label)}_sd`, `${safe(c.label)}_n`));
    const f = (v, d) => (isFinite(v) ? v.toFixed(d) : "");
    let csv = cols.join(",") + "\n";
    const grid = msPlotSpecs[0].freqs;
    for (let b = 0; b < grid.length; b++) {
      const row = [grid[b].toFixed(5)];
      msPlotSpecs.forEach((c) => row.push(f(c.amp[b], 6), f(c.sd[b], 6), c.cnt[b]));
      csv += row.join(",") + "\n";
    }
    await dlFile(baseName() + suffix() + ".csv", csv, "text/csv", { exactName: true });
  }

  async function msExportLabelledTable() {
    if (!msRows.length) return;
    const clean = (s) => String(s).replace(/[\t\r\n]+/g, " ");
    let txt =
      "Selection\tView\tChannel\tBegin Time (s)\tEnd Time (s)\tLow Freq (Hz)\tHigh Freq (Hz)\tBegin File\tFile Offset (s)\tSource Table\tIncluded\tAnnotation\tLabel Source\tAssistant Confidence\n";
    msRows.forEach((r, i) => {
      const e = rowEntry(r);
      txt +=
        [
          i + 1,
          "Spectrogram 1",
          1,
          r.t0.toFixed(6),
          r.t1.toFixed(6),
          (r.lo != null ? r.lo : 0).toFixed(2),
          (r.hi != null ? r.hi : e ? e.rate / 2 : 0).toFixed(2),
          clean(r.file || (e ? e.name : "")),
          r.t0.toFixed(6),
          clean(tableOf(r.tableId)?.name || ""),
          r.on && rowLive(r) ? "yes" : "no",
          clean((r.label || "").trim()),
          !(r.label || "").trim() ? "" : r.assist && r.assist.applied ? "assistant" : r.edited ? "hand" : "table",
          r.assist ? r.assist.conf.toFixed(3) : "",
        ].join("\t") + "\n";
    });
    await dlFile(baseName() + "_labelled.selections.txt", txt, "text/plain", { exactName: true });
  }

  // ── Export ────────────────────────────────────────────────────────
  function serialize(svgNode) {
    const clone = (svgNode || msSvgEl).cloneNode(true);
    clone.querySelectorAll(".ms-ui, .ms-brush").forEach((e) => e.remove());
    return new XMLSerializer().serializeToString(clone);
  }

  function baseName() {
    const t = ($("msFilePrefix")?.value || "").trim();
    const fallback = msMode === "tables" ? "classes" : msLabel || "meanspectra";
    return (t || fallback).replace(/[^\w.-]+/g, "_");
  }

  function suffix() {
    return msMode === "tables" ? "_class_meanspectra" : "_meanspectra";
  }

  // One Download for everything: the ticked figures (the spectra, and the
  // Difference PSD when it is shown) in the ticked formats, as one file per
  // figure or, with Single figure, stacked into one file; CSVs are always
  // one per figure.
  async function msExport() {
    const figs = [];
    if ($("msExSpec")?.checked && msSvgEl) figs.push({ node: msSvgEl, name: baseName() + suffix(), csv: msExportCsv });
    if ($("msExDiff")?.checked && msDiffSvg) figs.push({ node: msDiffSvg, name: diffBase(), csv: msExportDiffCsv });
    if (!figs.length) {
      alert($("msExDiff")?.checked && !msDiffSvg && !$("msExSpec")?.checked
        ? "The Difference PSD is not shown: tick Show A − B in the Difference PSD panel."
        : "Tick a figure to download.");
      return;
    }
    const png = $("msExPng")?.checked,
      svg = $("msExSvg")?.checked,
      csv = $("msExCsv")?.checked;
    if (!png && !svg && !csv) return alert("Tick PNG, SVG or CSV.");
    if ((png || svg) && $("msExSingle")?.checked && figs.length > 1) {
      const node = stackSvgs(figs.map((f) => f.node));
      const name = baseName() + "_figures";
      if (svg) await dlFile(name + ".svg", serialize(node), "image/svg+xml", { exactName: true });
      if (png) await exportPng(node, name + ".png");
    } else
      for (const f of figs) {
        if (svg) await dlFile(f.name + ".svg", serialize(f.node), "image/svg+xml", { exactName: true });
        if (png) await exportPng(f.node, f.name + ".png");
      }
    if (csv) for (const f of figs) await f.csv();
  }

  // The figures one above the other, each at its own size, in one SVG.
  function stackSvgs(nodes) {
    const sizes = nodes.map((n) => vbOf(n));
    const W = Math.max(...sizes.map((s) => s.w));
    const H = sizes.reduce((a, s) => a + s.h, 0);
    const out = svgEl("svg", { xmlns: NS, viewBox: `0 0 ${W} ${H}`, width: W, height: H, "font-family": "Arial,sans-serif" });
    out.appendChild(svgEl("rect", { x: 0, y: 0, width: W, height: H, fill: "#fff" }));
    let y = 0;
    nodes.forEach((n, i) => {
      const c = n.cloneNode(true);
      c.removeAttribute("style");
      c.setAttribute("x", 0);
      c.setAttribute("y", y);
      c.setAttribute("width", sizes[i].w);
      c.setAttribute("height", sizes[i].h);
      out.appendChild(c);
      y += sizes[i].h;
    });
    return out;
  }

  function vbOf(node) {
    const v = (node.getAttribute("viewBox") || "").split(/[\s,]+/).map(Number);
    return { w: v[2] || 0, h: v[3] || 0 };
  }

  async function exportPng(svgNode, fileName) {
    const vb = { width: vbOf(svgNode).w, height: vbOf(svgNode).h };
    const scale = 3;
    const url = URL.createObjectURL(new Blob([serialize(svgNode)], { type: "image/svg+xml" }));
    const img = new Image();
    img.onload = async () => {
      const c = document.createElement("canvas");
      c.width = vb.width * scale;
      c.height = vb.height * scale;
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      c.toBlob(async (blob) => {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        await dlFile(fileName, bytes, "image/png", { exactName: true });
      }, "image/png");
    };
    img.src = url;
  }

  async function msExportCsv() {
    if (msMode === "tables") return msExportClassCsv();
    if (!msFull) return;
    const groups = brushGroups(); // one column per label, its selections pooled
    const cols = ["frequency_khz", "mean"].concat(
      groups.map((g) => `${g.name}_n${g.n}`.replace(/[^\w.-]+/g, "_")),
    );
    let csv = cols.join(",") + "\n";
    for (let b = 0; b < msFull.freqs.length; b++) {
      const row = [msFull.freqs[b].toFixed(5), msFull.amp[b].toFixed(6)];
      groups.forEach((g) => row.push(g.spec.amp[b].toFixed(6)));
      csv += row.join(",") + "\n";
    }
    await dlFile(baseName() + "_meanspectra.csv", csv, "text/csv", { exactName: true });
  }

  window.addEventListener("resize", () => {
    const v = $("mainview-meanspec");
    if (v && v.offsetParent !== null) {
      msDraw();
      msDrawViewer();
    }
  });

  window.msRenderLibPicker = msRenderLibPicker;
  window.msDraw = msDraw;
  window.msBrushZoom = msBrushZoom;
  window.msBrushZoomFit = msBrushZoomFit;
  window.msBrushZoomToSel = msBrushZoomToSel;
  window.msOnNameChoice = msOnNameChoice;
  window.msOnWlChange = msOnWlChange;
  window.msAddSelection = msAddSelection;
  window.msClearSelections = msClearSelections;
  window.msExport = msExport;
  window.msOnModeChange = msOnModeChange;
  window.msImportTables = msImportTables;
  window.msClearTables = msClearTables;
  window.msOnLabelColChange = msOnLabelColChange;
  window.msLabelPicked = msLabelPicked;
  window.msPickAll = msPickAll;
  window.msIncludePicked = msIncludePicked;
  window.msExportLabelledTable = msExportLabelledTable;
  window.msDrawDiff = msDrawDiff;
  window.msSaveAnnotations = msSaveAnnotations;
  window.msLayerSplit = msLayerSplit;
  window.msLayerAdd = msLayerAdd;
  window.msGroupSuggest = msGroupSuggest;
  window.msOnGroupToggle = () => {
    renderGroups(true);
    msDraw();
  };
  window.msAssistRun = msAssistRun;
  window.msAssistNext = msAssistNext;
  window.msAssistUndo = msAssistUndo;

})();
