"use strict";
// Motion tab: share a window, tab or screen, draw a box around the moving part, and turn the motion
// inside it into a 0..1 signal that can drive suction and vibration (live, through timeline
// "Follow motion" clips, or recorded into Curve clips). Everything runs in this page; no frames
// leave the computer.
//
// Frames come from MediaStreamTrackProcessor when the browser has it (Chrome and Brave do): it keeps
// delivering while this tab is hidden, unlike requestAnimationFrame. Otherwise a <video> element is
// sampled from the Worker timer.

const motion = {
  stream: null, track: null, reader: null, video: null, vtimer: null, running: false,
  roi: { x: 0, y: 0, w: 1, h: 1 },
  cv: null, cx: null, prev: null, prevProf: null,
  hist: [], target: 0, out: 0, pos: 0, mark: null,
  lastProc: 0, lastFrameAt: 0, lastMotionAt: 0, lastDraw: 0, frames: 0, fpsAt: 0,
  graph: [], rec: null, liveSt: {}, vw: 0, vh: 0,

  init() {
    try { const r = JSON.parse(localStorage.getItem("kiiroo.roi")); if (r && r.w > 0) this.roi = r; } catch (_) {}
    $("mvPick").onclick = () => this.pick();
    $("mvStopCap").onclick = () => this.stopCapture("stopped");
    $("mvFull").onclick = () => this.setRoi({ x: 0, y: 0, w: 1, h: 1 });
    $("mvMode").onchange = $("mvTrack").onchange = () => this.reset();
    $("mvRec").onclick = () => this.toggleRec();
    for (const id of ["mvDriveS", "mvDriveV"]) $(id).onchange = () => { if (!$(id).checked) this.endLive(id); };
    this.bindRoi();
    every(50, () => this.live());
    this.drawIdle();
  },

  // ---- capture
  srcLabel: "",
  // surface: "window" preselects the app-window list in the browser's picker (the clip panel uses it).
  async pick(surface) {
    if (!navigator.mediaDevices?.getDisplayMedia) { log("error", "this browser can't share windows"); return; }
    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 30, max: 30 }, ...(surface ? { displaySurface: surface } : {}) }, audio: false,
        selfBrowserSurface: "exclude", surfaceSwitching: "include", monitorTypeSurfaces: "include",
      });
    } catch (e) { log("motion", "sharing cancelled (" + e.name + ")"); return; }
    await this.useStream(stream);
  },
  async useStream(stream) {
    this.stopCapture("switching source", true);
    this.stream = stream; this.track = stream.getVideoTracks()[0];
    this.track.onended = () => this.stopCapture("sharing ended");
    const surf = this.track.getSettings().displaySurface || "source";
    this.srcLabel = `${surf}: ${this.track.label}`;
    $("mvSrc").textContent = "sharing " + this.srcLabel;
    log("motion", `sharing ${surf}: ${this.track.label}`);
    this.running = true; this.reset();
    if (typeof MediaStreamTrackProcessor === "function") {
      const reader = new MediaStreamTrackProcessor({ track: this.track }).readable.getReader();
      this.reader = reader;
      (async () => {
        while (this.running && this.reader === reader) {
          let r; try { r = await reader.read(); } catch (_) { break; }
          if (r.done) break;
          const f = r.value;
          try { this.process(f, f.displayWidth, f.displayHeight); } catch (e) { log("error", "motion: " + e.message); } finally { f.close(); }
        }
      })();
    } else {
      this.video = document.createElement("video"); this.video.muted = true; this.video.srcObject = stream; await this.video.play();
      this.vtimer = every(33, () => { const v = this.video; if (v && v.readyState >= 2) this.process(v, v.videoWidth, v.videoHeight); });
    }
  },
  stopCapture(why, quiet = false) {
    this.running = false;
    if (this.reader) { this.reader.cancel().catch(() => {}); this.reader = null; }
    if (this.vtimer) { cancelEvery(this.vtimer); this.vtimer = null; }
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = this.track = this.video = null;
    if (!quiet) { $("mvSrc").textContent = "not sharing"; log("motion", why); this.drawIdle(); if ($("inspMv")) this.drawIdle($("inspMv")); }
  },
  reset() { this.prev = null; this.prevProf = null; this.hist = []; this.pos = 0; this.target = 0; this.out = 0; this.lastMotionAt = 0; },
  setRoi(r) { this.roi = r; localStorage.setItem("kiiroo.roi", JSON.stringify(r)); this.reset(); },

  // Output with a freshness check: a frozen or stopped source reads as no motion.
  value() { return this.running && performance.now() - this.lastFrameAt < 700 ? this.out : 0; },

  // ---- analysis
  process(src, w, h) {
    const t = performance.now();
    if (t - this.lastProc < 30 || !w || !h) return;    // ~30 analyses a second at most
    const dt = this.lastProc ? Math.min(200, t - this.lastProc) : 33;
    this.lastProc = t; this.vw = w; this.vh = h;
    this.frames++; if (t - this.fpsAt > 1000) { $("mvFps").textContent = `${this.frames} fps analysed`; this.frames = 0; this.fpsAt = t; }

    const r = this.roi, sx = r.x * w, sy = r.y * h, sw = r.w * w, sh = r.h * h;
    const W = 96, H = clamp(Math.round(W * sh / sw), 16, 160);
    if (!this.cv || this.cv.width !== W || this.cv.height !== H) {
      this.cv = new OffscreenCanvas(W, H); this.cx = this.cv.getContext("2d", { willReadFrequently: true }); this.prev = null; this.prevProf = null;
    }
    this.cx.drawImage(src, sx, sy, sw, sh, 0, 0, W, H);
    const d = this.cx.getImageData(0, 0, W, H).data, N = W * H, g = new Float32Array(N);
    for (let i = 0; i < N; i++) g[i] = 0.299 * d[4 * i] + 0.587 * d[4 * i + 1] + 0.114 * d[4 * i + 2];
    this.drawView(src, w, h, t);
    if (!this.prev) { this.prev = g; return; }

    // Pixels that changed by more than the threshold count as motion.
    const thr = 64 - +$("mvSens").value;
    let moving = 0, mx = 0, my = 0, mw = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x, dv = Math.abs(g[i] - this.prev[i]);
      if (dv > thr) { moving++; mx += x * dv; my += y * dv; mw += dv; }
    }
    const act = moving / N, isMotion = act > 0.002, mode = $("mvMode").value;
    if (isMotion) this.lastMotionAt = t;
    this.mark = isMotion && mw ? [mx / mw / (W - 1), my / mw / (H - 1)] : null;
    let raw = null;
    if (mode === "act") raw = act;
    else if ($("mvTrack").value === "centroid") { if (this.mark) raw = mode === "y" ? this.mark[1] : this.mark[0]; }
    else {
      // Image shift: compare this frame's brightness profile along the axis with the last one and
      // integrate the best-matching offset. A leak pulls the position back to centre, so drift
      // fades over about the auto-range window.
      const prof = this.profile(g, W, H, mode);
      if (this.prevProf && isMotion) this.pos += this.bestShift(this.prevProf, prof) / prof.length;
      this.prevProf = prof;
      this.pos *= Math.exp(-dt / (+$("mvRange").value * 1000));
      raw = this.pos;
    }
    this.prev = g;

    // Auto-range: map to 0..1 against the 5th-95th percentile of the last few seconds.
    const win = +$("mvRange").value * 1000;
    if (raw !== null) this.hist.push([t, raw]);
    while (this.hist.length && t - this.hist[0][0] > win) this.hist.shift();
    let n = null;
    if (raw !== null && this.hist.length > 3) {
      const v = this.hist.map((x) => x[1]).sort((a, b) => a - b), q = (p) => v[Math.floor(p * (v.length - 1))];
      const lo = mode === "act" ? 0 : q(0.05), hi = mode === "act" ? Math.max(q(0.95), 0.01) : q(0.95);
      n = hi - lo > 1e-4 ? clamp((raw - lo) / (hi - lo), 0, 1) : 0.5;
      if (mode === "y") n = 1 - n;     // higher in the picture = more
    }
    if (n !== null) this.target = $("mvInvert").checked ? 1 - n : n;
    if (t - this.lastMotionAt > +$("mvIdle").value * 1000) this.target = 0;   // nothing moving: let go
    const tau = +$("mvSmooth").value;
    this.out = tau < 1 ? this.target : this.out + (this.target - this.out) * (1 - Math.exp(-dt / tau));
    this.lastFrameAt = t;

    this.graph.push([t, this.target, this.out]);
    while (this.graph.length && t - this.graph[0][0] > 10000) this.graph.shift();
    if (this.rec && t - (this.rec.last || 0) >= 50) { this.rec.points.push([t, this.out]); this.rec.last = t; $("mvRecState").textContent = `recording ${((t - this.rec.points[0][0]) / 1000).toFixed(1)} s`; }
    $("mvOut").style.width = this.out * 100 + "%"; if ($("inspMvOut")) $("inspMvOut").style.width = this.out * 100 + "%"; $("mvOutV").textContent = Math.round(this.out * 100) + "%";
    if (!document.hidden && t - this.lastDraw > 66) { this.lastDraw = t; this.drawGraph(); }
  },
  profile(g, W, H, mode) {
    const L = mode === "x" ? W : H, P = new Float32Array(L);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) P[mode === "x" ? x : y] += g[y * W + x];
    let m = 0; for (let i = 0; i < L; i++) { P[i] /= mode === "x" ? H : W; m += P[i]; }
    m /= L; for (let i = 0; i < L; i++) P[i] -= m;      // ignore overall brightness changes
    return P;
  },
  bestShift(A, B) {
    const L = A.length, S = Math.max(2, Math.floor(L / 4)), err = [];
    for (let s = -S; s <= S; s++) {
      let e = 0, n = 0;
      for (let k = Math.max(0, -s); k < Math.min(L, L - s); k++) { e += Math.abs(A[k] - B[k + s]); n++; }
      err.push(n ? e / n : Infinity);
    }
    let i = 0; for (let j = 1; j < err.length; j++) if (err[j] < err[i]) i = j;
    let s = i - S;
    if (i > 0 && i < err.length - 1) { const a = err[i - 1], b = err[i], c = err[i + 1], den = a - 2 * b + c; if (den > 1e-6) s += 0.5 * (a - c) / den; }
    return s;   // positive: the picture moved down (or right)
  },

  // ---- drawing
  drawView(src, w, h, t) {
    if (document.hidden || t - this.lastDraw < 66) return;
    for (const c of [$("mvView"), $("inspMv")]) if (c && c.offsetParent !== null) this.drawOn(c, src, w, h);
  },
  drawOn(c, src, w, h) {
    const cw = c.clientWidth || 640, ch = Math.round(cw * h / w);
    if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; }
    const x = c.getContext("2d"); x.drawImage(src, 0, 0, cw, ch);
    const r = this.roi;
    x.fillStyle = "rgba(0,0,0,.45)";
    x.fillRect(0, 0, cw, r.y * ch); x.fillRect(0, (r.y + r.h) * ch, cw, ch); x.fillRect(0, r.y * ch, r.x * cw, r.h * ch); x.fillRect((r.x + r.w) * cw, r.y * ch, cw, r.h * ch);
    x.strokeStyle = "#6aa8ff"; x.lineWidth = 2; x.strokeRect(r.x * cw, r.y * ch, r.w * cw, r.h * ch);
    if (this.mark) { x.fillStyle = "#ffd24a"; x.beginPath(); x.arc((r.x + this.mark[0] * r.w) * cw, (r.y + this.mark[1] * r.h) * ch, 6, 0, 7); x.fill(); }
    if (this.drag) { x.strokeStyle = "#fff"; x.setLineDash([5, 4]); const d = this.drag; x.strokeRect(d.x * cw, d.y * ch, d.w * cw, d.h * ch); x.setLineDash([]); }
  },
  drawIdle(c = $("mvView")) {
    const x = c.getContext("2d");
    x.fillStyle = "#0f1114"; x.fillRect(0, 0, c.width, c.height);
    x.fillStyle = "#9aa3ad"; x.font = "14px system-ui"; x.fillText("Choose a window or tab to start", 20, 30);
  },
  drawGraph() {
    const c = $("mvGraph"), cw = c.clientWidth || 640, ch = c.height; if (c.width !== cw) c.width = cw;
    const x = c.getContext("2d"), t1 = performance.now(), t0 = t1 - 10000;
    x.fillStyle = "#0f1114"; x.fillRect(0, 0, cw, ch);
    const yOf = (v) => ch - 4 - v * (ch - 8);
    if ($("mvDriveS").checked) {   // suction bands, so the thresholds can be tuned by eye
      const rel = +$("mvRel").value / 100, hold = +$("mvHold").value / 100;
      x.fillStyle = "rgba(192,57,43,.18)"; x.fillRect(0, yOf(rel), cw, ch - yOf(rel));
      x.fillStyle = "rgba(19,138,125,.18)"; x.fillRect(0, yOf(hold), cw, yOf(rel) - yOf(hold));
    }
    for (const [k, col] of [[1, "rgba(154,163,173,.6)"], [2, "#6aa8ff"]]) {
      x.strokeStyle = col; x.lineWidth = k === 2 ? 2 : 1; x.beginPath();
      this.graph.forEach((p, i) => { const px = (p[0] - t0) / 10000 * cw, py = yOf(p[k]); i ? x.lineTo(px, py) : x.moveTo(px, py); });
      x.stroke();
    }
  },
  bindRoi(c = $("mvView")) {
    const at = (e) => { const b = c.getBoundingClientRect(); return [clamp((e.clientX - b.left) / b.width, 0, 1), clamp((e.clientY - b.top) / b.height, 0, 1)]; };
    c.onpointerdown = (e) => {
      const [x0, y0] = at(e); c.setPointerCapture(e.pointerId);
      c.onpointermove = (m) => { const [x1, y1] = at(m); this.drag = { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) }; };
      c.onpointerup = () => {
        c.onpointermove = c.onpointerup = null;
        if (this.drag && this.drag.w > 0.03 && this.drag.h > 0.03) { this.setRoi(this.drag); log("motion", "detection box set"); }
        this.drag = null;
      };
    };
  },

  // ---- live drive and recording
  live() {
    if (timeline.playing) return;            // the timeline owns the outputs while it plays
    const v = this.value();
    if ($("mvDriveS").checked) suctionFromAmount(v, { rel: +$("mvRel").value, hold: +$("mvHold").value, min: +$("mvMin").value, max: +$("mvMax").value }, this.liveSt, "motion");
    if ($("mvDriveV").checked) { const lo = +$("mvVlo").value / 100, hi = +$("mvVhi").value / 100, x = lo + (hi - lo) * v; drive.vibe(x, x); }
  },
  endLive(id) {
    if (id === "mvDriveS") { drive.release("motion drive off"); this.liveSt = {}; }
    else drive.vibe(0, 0, true);
  },
  stopDrive() { $("mvDriveS").checked = false; $("mvDriveV").checked = false; this.liveSt = {}; },
  toggleRec() {
    if (!this.rec) {
      if (!this.running) { log("motion", "share a window first"); return; }
      this.rec = { points: [] }; $("mvRec").textContent = "■ Stop and add to timeline"; $("mvRec").classList.add("danger"); return;
    }
    const pts = this.rec.points; this.rec = null;
    $("mvRec").textContent = "● Record"; $("mvRec").classList.remove("danger"); $("mvRecState").textContent = "";
    if (pts.length < 10) { log("motion", "recording too short"); return; }
    timeline.addCurve($("mvRecLane").value, pts);
    $("mvRecState").textContent = "added to the timeline";
  },
};
