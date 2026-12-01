// Voice notes: find stretches of human speech in a recording and remove the
// voice from them. Loaded after main.js and pp_spectral_select.js.
//
//   Detection  Silero VAD (a 2 MB ONNX model, bundled in vendor/silero) run
//              with onnxruntime-web over the recording at 16 kHz.
//   Contour    Within each stretch found, the time × frequency bins where the
//              voice rises above the recording's own background become a
//              spectral selection shaped like the voice (a "mask" shape of
//              pp_spectral_select.js). Sound that is there all the time —
//              steady insect song, hum — is part of the background, so it is
//              left out of the contour and survives the Vanish.
//   Vanish     the contours are replaced by matched background noise
//              (pp_spectral_select.js's spectral Vanish), as one Undo step.
//
// Everything runs on this computer.

const VN_SR = 16000; // the detection model works at 16 kHz
const VN_CHUNK = 512; // Silero frame: 32 ms
const VN_CTX = 64; // Silero context carried between frames
const VN_BLOCK = 960 * VN_CHUNK; // samples per VAD block (30.72 s at 16 kHz)

const VN = {
  ranges: [], // {t0, t1, conf}
  key: "", // which recording/timeline the ranges belong to
  vad: null, // onnx session
  busy: false,
  cancel: false,
  detCfg: "", // detection settings the current list was made with
};

// The settings that decide the result. A list made with other settings than
// the ones showing now is out of date.
function vnDetectCfg() {
  return vnEl("vnSens").value + "|" + vnEl("vnMin").value;
}

// ── onnxruntime-web setup (same as the Clustering module) ───────────────
function vnOrtInit() {
  if (typeof ort === "undefined") throw new Error("onnxruntime-web is missing (vendor/ort).");
  if (vnOrtInit.done) return;
  const base = new URL("vendor/ort/", document.baseURI).href;
  ort.env.wasm.wasmPaths = {
    mjs: base + "ort-wasm-simd-threaded.mjs",
    wasm: base + "ort-wasm-simd-threaded.wasm",
  };
  ort.env.wasm.numThreads = 1;
  vnOrtInit.done = true;
}

// ── audio at 16 kHz ─────────────────────────────────────────────────────
// `nOut` samples of `sig` (sample rate `sr`) starting at `startSec`, resampled
// to 16 kHz (low-passed first when downsampling). Reads a little before and
// after so the filter's edges fall outside what is returned. Out-of-range
// parts are zero.
function vnAudio16k(sig, sr, startSec, nOut) {
  const out = new Float32Array(nOut);
  const margin = 0.2;
  const s0 = Math.max(0, Math.floor((startSec - margin) * sr));
  const s1 = Math.min(sig.length, Math.ceil((startSec + nOut / VN_SR + margin) * sr));
  if (s1 <= s0) return out;
  const seg = sig.subarray(s0, s1);
  let y;
  if (sr === VN_SR) y = seg;
  else if (sr > VN_SR) y = applyResample(seg, sr, VN_SR);
  else y = _resampleLinear(seg, sr / VN_SR, Math.max(1, Math.round((seg.length * VN_SR) / sr)));
  const off = Math.round((startSec - s0 / sr) * VN_SR);
  for (let i = 0; i < nOut; i++) {
    const k = i + off;
    if (k >= 0 && k < y.length) out[i] = y[k];
  }
  return out;
}

// ── voice activity detection ────────────────────────────────────────────
async function vnLoadVad() {
  if (VN.vad) return VN.vad;
  vnOrtInit();
  const res = await fetch(new URL("vendor/silero/silero_vad.onnx", document.baseURI).href);
  if (!res.ok) throw new Error("the voice-detection model (vendor/silero/silero_vad.onnx) is missing");
  VN.vad = await ort.InferenceSession.create(new Uint8Array(await res.arrayBuffer()), {
    executionProviders: ["wasm"],
  });
  return VN.vad;
}

// Speech probability for every 32 ms frame of `sig`. onProgress(0..1).
async function vnVadProbs(sig, sr, onProgress) {
  const sess = await vnLoadVad();
  const total = sig.length / sr;
  const nFrames = Math.ceil((total * VN_SR) / VN_CHUNK);
  const probs = new Float32Array(nFrames);
  let state = new Float32Array(2 * 1 * 128);
  let ctx = new Float32Array(VN_CTX);
  const srT = new ort.Tensor("int64", BigInt64Array.from([BigInt(VN_SR)]), []);
  const buf = new Float32Array(VN_CTX + VN_CHUNK);
  let f = 0,
    tick = 0;
  for (let b0 = 0; f < nFrames; b0 += VN_BLOCK) {
    if (VN.cancel) throw new Error("cancelled");
    const x = vnAudio16k(sig, sr, b0 / VN_SR, VN_BLOCK);
    for (let k = 0; k + VN_CHUNK <= VN_BLOCK && f < nFrames; k += VN_CHUNK, f++) {
      buf.set(ctx, 0);
      buf.set(x.subarray(k, k + VN_CHUNK), VN_CTX);
      ctx = buf.slice(VN_CHUNK);
      const out = await sess.run({
        input: new ort.Tensor("float32", buf.slice(), [1, VN_CTX + VN_CHUNK]),
        state: new ort.Tensor("float32", state, [2, 1, 128]),
        sr: srT,
      });
      probs[f] = out.output.data[0];
      state = Float32Array.from(out.stateN.data);
      if (++tick % 64 === 0) await new Promise((r) => setTimeout(r, 0));
    }
    if (onProgress) onProgress(Math.min(1, f / nFrames));
  }
  return probs;
}

// Speech probabilities -> time ranges. Hysteresis (a stretch starts at
// `thr` and ends once the probability stays below thr-0.15), then stretches
// separated by less than `minSilence` are joined, short ones are dropped, and
// each is padded a little so a word's first and last sounds are inside.
function vnSegments(probs, dur, o) {
  const thr = o.thr,
    neg = Math.max(0.01, thr - 0.15),
    fd = VN_CHUNK / VN_SR;
  const raw = [];
  let start = -1,
    lastHi = -1;
  for (let i = 0; i < probs.length; i++) {
    const p = probs[i];
    if (start < 0) {
      if (p >= thr) {
        start = i;
        lastHi = i;
      }
    } else if (p >= neg) {
      lastHi = i;
    } else if ((i - lastHi) * fd >= o.minSilence) {
      raw.push([start, lastHi + 1]);
      start = -1;
    }
  }
  if (start >= 0) raw.push([start, lastHi + 1]);
  // Join stretches closer than minSilence.
  const joined = [];
  for (const r of raw) {
    const p = joined[joined.length - 1];
    if (p && (r[0] - p[1]) * fd < o.minSilence) p[1] = r[1];
    else joined.push(r.slice());
  }
  const out = [];
  for (const [a, b] of joined) {
    if ((b - a) * fd < o.minSpeech) continue;
    let s = 0,
      n = 0;
    for (let i = a; i < b; i++) {
      s += probs[i];
      n++;
    }
    out.push({
      t0: Math.max(0, a * fd - o.pad),
      t1: Math.min(dur, b * fd + o.pad),
      conf: s / Math.max(1, n),
    });
  }
  // Padding can make neighbours touch.
  const merged = [];
  for (const r of out) {
    const p = merged[merged.length - 1];
    if (p && r.t0 <= p.t1) {
      p.conf = (p.conf * (p.t1 - p.t0) + r.conf * (r.t1 - r.t0)) / (r.t1 - p.t0);
      p.t1 = r.t1;
    } else merged.push(r);
  }
  return merged;
}

function vnEl(id) {
  return document.getElementById(id);
}
function vnStatus(msg, isErr) {
  const e = vnEl("vnStatus");
  if (!e) return;
  e.textContent = msg || "";
  e.style.color = isErr ? "#f85149" : "var(--txt3)";
}
function vnFmt(t) {
  const m = Math.floor(t / 60),
    s = t - m * 60;
  return m + ":" + (s < 10 ? "0" : "") + s.toFixed(1);
}
function vnTimelineKey() {
  return (typeof currentAudioFileName === "string" ? currentAudioFileName : "") + "|" + sampleRate + "|" + (duration || 0).toFixed(5);
}
// The ranges are positions on the current timeline. Edits that move the
// timeline (or another recording) make them meaningless, so drop them.
function vnCheckKey() {
  if (VN.ranges.length && VN.key !== vnTimelineKey()) {
    vnStopPlay();
    VN.ranges = [];
    vnRender();
    vnStatus("");
  }
}
function vnRefreshButtons() {
  const has = VN.ranges.length > 0 && !!(typeof rawSamples !== "undefined" && rawSamples);
  const loaded = typeof rawSamples !== "undefined" && !!rawSamples;
  const set = (id, on) => {
    const b = vnEl(id);
    if (b) b.disabled = !on;
  };
  set("btnVnDetect", loaded || VN.busy);
  set("btnVnSelect", has && !VN.busy);
  set("btnVnVanish", has && !VN.busy);
  set("btnVnDelete", has && !VN.busy);
  set("btnVnCsv", has);
}
function vnRender() {
  const box = vnEl("vnList");
  if (!box) return;
  if (!VN.ranges.length) {
    box.innerHTML = "";
    box.style.display = "none";
  } else {
    box.style.display = "";
    box.innerHTML = VN.ranges
      .map(
        (r, i) =>
          '<div style="border-bottom:1px solid var(--border);padding:3px 0">' +
          '<div class="row" style="gap:4px;align-items:center;font-size:11px">' +
          '<a href="#" onclick="vnSelect(' + i + ');return false" style="color:#58a6ff;text-decoration:none" title="Select this stretch on the waveform">' +
          vnFmt(r.t0) + " – " + vnFmt(r.t1) + "</a>" +
          '<span style="color:var(--txt3)">' + (r.t1 - r.t0).toFixed(1) + " s · " + Math.round(r.conf * 100) + "%</span>" +
          '<button id="vnPlay' + i + '" onclick="vnPlay(' + i + ')" style="font-size:10px;padding:0 6px" title="Listen to this stretch (at the playback speed set in the playback bar)">&#9654;</button>' +
          '<button onclick="vnSelectContours([' + i + '])" style="font-size:10px;padding:0 5px" title="Outline the voice in this stretch only">&#10147;</button>' +
          '<span style="flex:1"></span>' +
          '<button onclick="vnRemove(' + i + ')" style="font-size:10px;padding:0 5px" title="Remove this stretch from the list (it is then left alone by Select, Vanish and Delete)">&#10005;</button>' +
          "</div></div>",
      )
      .join("");
  }
  vnRefreshButtons();
  if (VN.play.i >= VN.ranges.length) vnStopPlay();
  vnMarkPlaying();
  if (typeof render === "function") render();
}

// ── listening to one stretch ────────────────────────────────────────────
// Plays just that part of the recording, so a note can be checked without going
// back to the waveform. Uses the playback speed set in the playback bar.
VN.play = { i: -1, node: null };
function vnMarkPlaying() {
  VN.ranges.forEach((r, k) => {
    const b = vnEl("vnPlay" + k);
    if (b) b.innerHTML = VN.play.i === k ? "&#9632;" : "&#9654;";
  });
}
function vnStopPlay() {
  const n = VN.play.node;
  VN.play = { i: -1, node: null };
  if (n) {
    n.onended = null;
    try {
      n.stop();
    } catch (e) {}
  }
  vnMarkPlaying();
}
function vnPlay(i) {
  if (VN.play.i === i) {
    vnStopPlay();
    return;
  }
  vnStopPlay();
  const r = VN.ranges[i];
  if (!r || typeof rawSamples === "undefined" || !rawSamples) return;
  if (typeof isPlaying !== "undefined" && isPlaying) pausePb(); // not both at once
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state !== "running") audioCtx.resume();
  const a = Math.max(0, Math.floor(r.t0 * sampleRate)),
    b = Math.min(rawSamples.length, Math.ceil(r.t1 * sampleRate));
  if (b - a < 2) return;
  const buf = audioCtx.createBuffer(1, b - a, sampleRate);
  buf.copyToChannel(rawSamples.subarray(a, b), 0);
  const node = audioCtx.createBufferSource();
  node.buffer = buf;
  node.playbackRate.value = typeof currentPlayRate === "function" ? currentPlayRate() : 1;
  node.connect(audioCtx.destination);
  node.onended = () => {
    if (VN.play.node === node) {
      VN.play = { i: -1, node: null };
      vnMarkPlaying();
    }
  };
  node.start();
  VN.play = { i, node };
  vnMarkPlaying();
}
function vnSelect(i) {
  const r = VN.ranges[i];
  if (!r) return;
  ppSel = { t0: r.t0, t1: r.t1 };
  if (r.t0 < viewStart || r.t1 > viewStart + viewDur) {
    viewStart = Math.max(0, Math.min(r.t0 - 0.1 * viewDur, duration - viewDur));
  }
  if (typeof updatePpSelReadout === "function") updatePpSelReadout();
  render();
  if (typeof renderMinimap === "function") renderMinimap();
}
function vnRemove(i) {
  vnStopPlay();
  VN.ranges.splice(i, 1);
  vnRender();
}

// Drawn from main.js's drawOverlay (Preprocessing only).
function vnDrawOverlay(ctx, tx, W, H) {
  if (!VN.ranges.length || VN.key !== vnTimelineKey()) return;
  ctx.save();
  for (const r of VN.ranges) {
    const a = tx(r.t0),
      b = tx(r.t1);
    if (b < 0 || a > W) continue;
    const x0 = Math.max(0, a),
      x1 = Math.min(W, b);
    ctx.globalAlpha = 0.16;
    ctx.fillStyle = "#bc8cff";
    ctx.fillRect(x0, 0, x1 - x0, H);
    ctx.globalAlpha = 0.9;
    ctx.fillStyle = "#bc8cff";
    ctx.fillRect(x0, 0, x1 - x0, 3);
  }
  ctx.restore();
}

async function vnDetect() {
  if (VN.busy) {
    VN.cancel = true; // the button reads "Cancel" while running
    return;
  }
  if (typeof rawSamples === "undefined" || !rawSamples) return;
  const sens = parseFloat(vnEl("vnSens").value) || 0.5;
  const minSp = parseFloat(vnEl("vnMin").value);
  const btn = vnEl("btnVnDetect");
  VN.busy = true;
  VN.cancel = false;
  btn.textContent = "Cancel";
  vnRefreshButtons();
  btn.disabled = false;
  const sig = rawSamples,
    sr = sampleRate,
    dur = duration,
    key = vnTimelineKey(),
    cfg = vnDetectCfg();
  try {
    vnStatus("Loading the voice-detection model…");
    const t0 = performance.now();
    const probs = await vnVadProbs(sig, sr, (p) => vnStatus("Looking for voice… " + Math.round(p * 100) + "%"));
    const ranges = vnSegments(probs, dur, {
      thr: sens,
      minSpeech: isFinite(minSp) ? minSp : 0.25,
      minSilence: 0.4,
      pad: 0.15,
    });
    if (vnTimelineKey() !== key) throw new Error("the recording changed while it was being analysed");
    VN.ranges = ranges;
    VN.key = key;
    VN.detCfg = cfg;
    const tot = ranges.reduce((s, r) => s + r.t1 - r.t0, 0);
    vnStatus(
      ranges.length
        ? ranges.length + " stretch(es) of voice, " + tot.toFixed(1) + " s in total (" + ((performance.now() - t0) / 1000).toFixed(1) + " s to analyse). Click a time to see it on the waveform; Select voice outlines the voice itself."
        : "No voice found" + (sens > 0.35 ? ". A higher sensitivity finds fainter voices." : "."),
    );
    if (typeof log === "function") log("Voice notes: " + ranges.length + " stretch(es) found.", ranges.length ? "ok" : "");
  } catch (e) {
    vnStatus(e.message === "cancelled" ? "Cancelled." : "Voice detection failed: " + e.message, e.message !== "cancelled");
  }
  VN.busy = false;
  btn.textContent = "Detect voice";
  vnRender();
}

// ── acting on the stretches ─────────────────────────────────────────────
// ── voice contours ──────────────────────────────────────────────────────
// How far above the background a bin must be to count as voice, by the
// "contour" setting.
const VN_CONTOUR_DB = { tight: 12, normal: 8, wide: 5 };
const VN_BAND = [80, 12000]; // Hz searched for voice (capped at Nyquist)
const VN_MIN_CELLS = 40; // smallest island of voice kept (frames × bins)

// Base64 of a 0/1 byte array packed 8 to a byte (mask shapes carry this).
function vnPackBits(bits) {
  const bytes = new Uint8Array(Math.ceil(bits.length / 8));
  for (let i = 0; i < bits.length; i++) if (bits[i]) bytes[i >> 3] |= 1 << (i & 7);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// Contour of the voice in each range: a mask over STFT frames × bins of
// the displayed recording. Returns mask shapes (pp_spectral_select.js):
//   { kind: "mask", pts: [{t, f}], dt, df, w, h, bits }
// pts[0] is the time/frequency of the mask's first column/row (the anchor
// that moving a shape shifts), dt/df the size of one column/row, and bits
// the packed w × h grid, rows from low to high frequency.
function vnContours(ranges, thrDb) {
  const sig = rawSamples,
    sr = sampleRate,
    nyq = sr / 2;
  // ~25 ms analysis window: fine enough in time for syllables, in frequency
  // for the harmonics of a voice.
  let N = 256;
  while (N < 0.025 * sr && N < 4096) N <<= 1;
  const hop = N >> 2,
    half = N >> 1;
  // The grid starts at the first bin above DC, below the band searched, so
  // the outline can grow down over a low fundamental's skirt; only bins in
  // the band (kBand and up) can start it.
  const kLo = 1,
    kBand = Math.max(1, Math.floor((VN_BAND[0] * N) / sr)),
    kHi = Math.min(half - 1, Math.ceil((Math.min(VN_BAND[1], nyq * 0.98) * N) / sr));
  const K = kHi - kLo + 1;
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  const re = new Float64Array(N),
    im = new Float64Array(N);
  // dB of bins kLo..kHi of the frame starting at sample s, into out.
  const frameDb = (s, out) => {
    for (let i = 0; i < N; i++) {
      const j = s + i;
      re[i] = j >= 0 && j < sig.length ? sig[j] * win[i] : 0;
      im[i] = 0;
    }
    fft(re, im, N);
    for (let k = 0; k < K; k++) {
      const kk = kLo + k;
      out[k] = 10 * Math.log10(re[kk] * re[kk] + im[kk] * im[kk] + 1e-20);
    }
  };
  const inVoice = (t) => VN.ranges.some((r) => t >= r.t0 && t <= r.t1);

  // Background per bin: the median level over frames outside every voice
  // stretch (up to 1500, spread over the recording). With hardly any time
  // outside the voice, the 20th percentile of all frames stands in.
  const nAll = Math.max(1, Math.floor((sig.length - N) / hop) + 1);
  const step = Math.max(1, Math.floor(nAll / 3000));
  let bgFrames = [];
  for (let f = 0; f < nAll; f += step) if (!inVoice((f * hop + N / 2) / sr)) bgFrames.push(f);
  let pct = 0.5;
  if (bgFrames.length < 20) {
    bgFrames = [];
    for (let f = 0; f < nAll; f += step) bgFrames.push(f);
    pct = 0.2;
  }
  if (bgFrames.length > 1500) bgFrames = bgFrames.filter((_, i) => i % Math.ceil(bgFrames.length / 1500) === 0);
  const cols = bgFrames.map((f) => {
    const d = new Float32Array(K);
    frameDb(f * hop, d);
    return d;
  });
  const bg = new Float32Array(K);
  const tmp = new Float32Array(cols.length);
  for (let k = 0; k < K; k++) {
    for (let c = 0; c < cols.length; c++) tmp[c] = cols[c][k];
    tmp.sort();
    bg[k] = tmp[Math.min(tmp.length - 1, Math.floor(pct * tmp.length))];
  }

  const shapes = [];
  for (const r of ranges) {
    const f0 = Math.max(0, Math.floor((r.t0 * sr - N / 2) / hop)),
      f1 = Math.min(nAll - 1, Math.ceil((r.t1 * sr - N / 2) / hop));
    const W = f1 - f0 + 1;
    if (W < 2) continue;
    let m = new Uint8Array(W * K); // row-major by bin: m[k * W + c]
    const d = new Float32Array(K);
    for (let c = 0; c < W; c++) {
      frameDb((f0 + c) * hop, d);
      for (let k = kBand - kLo; k < K; k++) if (d[k] > bg[k] + thrDb) m[k * W + c] = 1;
    }
    // Drop specks: a bin needs at least 3 of its 8 neighbours set.
    const clean = new Uint8Array(W * K);
    for (let k = 0; k < K; k++)
      for (let c = 0; c < W; c++) {
        if (!m[k * W + c]) continue;
        let n = 0;
        for (let dk = -1; dk <= 1; dk++)
          for (let dc = -1; dc <= 1; dc++) {
            if (!dk && !dc) continue;
            const kk = k + dk,
              cc = c + dc;
            if (kk >= 0 && kk < K && cc >= 0 && cc < W && m[kk * W + cc]) n++;
          }
        if (n >= 3) clean[k * W + c] = 1;
      }
    // Drop small islands (under VN_MIN_CELLS connected cells): a voice is a
    // sizeable blob, a stray click or a flicker of the background is not.
    {
      const seen = new Uint8Array(W * K),
        stack = [];
      for (let i0 = 0; i0 < W * K; i0++) {
        if (!clean[i0] || seen[i0]) continue;
        const comp = [];
        stack.push(i0);
        seen[i0] = 1;
        while (stack.length) {
          const i = stack.pop();
          comp.push(i);
          const k = (i / W) | 0,
            c = i - k * W;
          const nb = [c > 0 ? i - 1 : -1, c < W - 1 ? i + 1 : -1, k > 0 ? i - W : -1, k < K - 1 ? i + W : -1];
          for (const j of nb) if (j >= 0 && clean[j] && !seen[j]) {
            seen[j] = 1;
            stack.push(j);
          }
        }
        if (comp.length < VN_MIN_CELLS) for (const i of comp) clean[i] = 0;
      }
    }
    // Grow the contour a little (2 frames, 2 bins) so onsets, decays and the
    // skirts of each harmonic are inside it.
    const grown = new Uint8Array(W * K);
    let any = false;
    for (let k = 0; k < K; k++)
      for (let c = 0; c < W; c++) {
        if (!clean[k * W + c]) continue;
        any = true;
        for (let dk = -2; dk <= 2; dk++)
          for (let dc = -2; dc <= 2; dc++) {
            const kk = k + dk,
              cc = c + dc;
            if (kk >= 0 && kk < K && cc >= 0 && cc < W) grown[kk * W + cc] = 1;
          }
      }
    if (!any) continue;
    const df = sr / N,
      dt = hop / sr;
    shapes.push({
      kind: "mask",
      // Column c is centred on frame f0 + c; row k on bin kLo + k. The grid
      // cell edges therefore start half a cell before those centres.
      pts: [{ t: ((f0 * hop + N / 2) / sr) - dt / 2, f: (kLo - 0.5) * df }],
      dt,
      df,
      w: W,
      h: K,
      bits: vnPackBits(grown),
      n: N, // the FFT size the contour was found at; Vanish uses it too
      voice: true,
    });
  }
  return shapes;
}

function vnContourDb() {
  const el = vnEl("vnContour");
  return VN_CONTOUR_DB[el ? el.value : "normal"] || 8;
}

// Outline the voice in the given stretches (all when omitted) as the
// spectral selection, and switch to the Hand tool so it can be checked,
// trimmed or moved before Vanish. Returns the number of contours.
function vnSelectContours(indices) {
  if (typeof rawSamples === "undefined" || !rawSamples || !VN.ranges.length) return 0;
  if (typeof ssShapes === "undefined") return 0;
  const ranges = (indices || VN.ranges.map((_, i) => i)).map((i) => VN.ranges[i]).filter(Boolean);
  const shapes = vnContours(ranges, vnContourDb());
  ssShapes = shapes;
  ppSel = null;
  if (typeof ssSetTool === "function") ssSetTool("hand");
  updatePpSelReadout();
  render();
  vnStatus(
    shapes.length
      ? "Outlined the voice in " + shapes.length + " stretch(es). Check it on the spectrogram (Hand tool: choose a contour, Delete to drop it), then Vanish."
      : "No voice stood out from the background in these stretches. A wider contour setting takes in fainter parts.",
  );
  return shapes.length;
}

// Select the contours and vanish them, as one Undo step.
function vnVanishAll() {
  if (!VN.ranges.length) return;
  vnStopPlay();
  const n = vnSelectContours();
  if (!n) return;
  if (typeof ssVanishSpectral === "function" && ssVanishSpectral())
    vnStatus("Replaced the voice in " + n + " stretch(es) with matched background noise. Undo Edit takes it back.");
}

function vnDeleteAll() {
  if (!VN.ranges.length) return;
  if (!confirm("Cut " + VN.ranges.length + " stretch(es) of voice out of the recording? The recording gets shorter, and detections and annotations made earlier are cleared. Each cut is a separate step in Undo.")) return;
  vnStopPlay();
  const list = VN.ranges.slice().sort((a, b) => b.t0 - a.t0);
  let n = 0;
  for (const r of list) if (ppDeleteSelection({ t0: r.t0, t1: r.t1 })) n++;
  VN.ranges = [];
  vnStatus("Cut " + n + " stretch(es) of voice.");
  vnRender();
}

function vnExport(kind) {
  if (!VN.ranges.length) return;
  const base = (typeof currentAudioFileName === "string" ? currentAudioFileName : "recording").replace(/\.[^/.]+$/, "");
  const s =
    "start_s,end_s,duration_s,confidence\n" +
    VN.ranges.map((r) => [r.t0.toFixed(3), r.t1.toFixed(3), (r.t1 - r.t0).toFixed(3), r.conf.toFixed(3)].join(",")).join("\n") +
    "\n";
  dlFile(base + "_voice.csv", s, "text/csv", { exactName: true });
}

if (typeof document !== "undefined") {
  document.addEventListener("DOMContentLoaded", () => {
    vnRefreshButtons();
  });
  // Keep the list honest when the recording or its timeline changes.
  setInterval(() => {
    if (typeof rawSamples !== "undefined") {
      vnCheckKey();
      vnRefreshButtons();
    }
  }, 1500);
}
