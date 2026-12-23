"use strict";
// Timeline: drag clips from the palette onto the Suction and Vibration lanes, tune them in the
// inspector, loop the whole thing. Plays through `drive`, so it works with either output.

const VIBE_SHAPES = [["steady", "Steady"], ["ramp", "Ramp up"], ["rampdown", "Ramp down"], ["wave", "Wave"], ["pulse", "Pulse"],
  ["saw", "Sawtooth"], ["heartbeat", "Heartbeat"], ["random", "Random"]];
const MOTORS = [["both", "Both motors"], ["m1", "Motor 1 only"], ["m2", "Motor 2 only"], ["offset", "Both, motor 2 offset"]];
const AMOUNT_FIELDS = [["rel", "Release below (%)", 0, 100, 1], ["hold", "Hold below (%)", 0, 100, 1],
  ["min", "Pump level from (%)", 1, 100, 1], ["max", "Pump level to (%)", 1, 100, 1]];
const LANES = [{ id: "suction", name: "Suction", dev: "PowerBlow" }, { id: "vibe", name: "Vibration", dev: "PowerShot" }];

// One-line explanations shown under settings that aren't obvious, keyed type.setting.
const VALVE_HINT = "First byte of the valve command (0x1402). Tri_Player and the field-tested Buttplug patch both send 255. A simple solenoid valve is either open or shut, so lower values probably change nothing; Test lab PB-7 checks it. Leave at 255 unless you're testing that.";
const HINTS = {
  "suck.from": "Pump strength at the start of the clip (capped by Max suction).",
  "suck.to": "Pump strength at the end; different from Start makes a ramp.",
  "suck.keepalive": "Kiiroo's app re-sends suction every 2 s to keep the pump going. Intiface only: Direct output pumps in short overlapping slices instead (see Test lab PB-11).",
  "hold.close": "Makes sure the valve is shut while the vacuum is held.",
  "release.openMs": "How long the valve stays open. 0 keeps it open for the whole clip.",
  "release.intensity": VALVE_HINT,
  "release.close": "Sends the valve-close command (00 04) when the clip ends, so the next suction builds straight away.",
  "stage.steps": "How many short vents, spread evenly over the clip.",
  "stage.vent": "How long each vent opens the valve. Shorter should let out less, if Test lab PB-2 confirms short bursts vent only part of the vacuum.",
  "stage.intensity": VALVE_HINT,
  "smotion.rel": "When the motion signal is below this, the valve opens.",
  "smotion.hold": "Between Release and this, the vacuum is held with the pump off.",
  "smotion.min": "Pump strength just above Hold…",
  "smotion.max": "…rising to this at full motion.",
  "vibe.lo": "The lowest point of the shape.",
  "vibe.hi": "The highest point of the shape.",
  "vibe.rate": "Waves, beats or pulses per second.",
  "vibe.duty": "How much of each beat the motors are on.",
  "vibe.fresh": "New random levels every time, on every loop. The picture is only an example. Unticked, it plays exactly what the picture shows.",
  "vibe.phase": "How far motor 2 lags motor 1. 180° makes them take turns.",
};
HINTS["scurve.rel"] = HINTS["smotion.rel"]; HINTS["scurve.hold"] = HINTS["smotion.hold"]; HINTS["scurve.min"] = HINTS["smotion.min"]; HINTS["scurve.max"] = HINTS["smotion.max"];

// Settings that only matter for some shapes or motor modes; hidden otherwise (type.setting → show?).
const SHOW_IF = {
  "suck.keepalive": () => drive.backend !== "direct",   // Direct re-sends every 0.45 s anyway
  "vibe.lo": (p) => p.shape !== "steady",
  "vibe.rate": (p) => !["steady", "ramp", "rampdown"].includes(p.shape),
  "vibe.duty": (p) => p.shape === "pulse",
  "vibe.fresh": (p) => p.shape === "random",
  "vibe.phase": (p) => p.motors === "offset" && !["steady", "ramp", "rampdown"].includes(p.shape),   // needs a repeating shape to shift
};

// Clip types. `direct: true` marks clips Intiface can't do faithfully.
const CLIP = {
  suck: { lane: "suction", name: "Suck", color: "#2f6fd6", dur: 2000, p: { from: 50, to: 50, keepalive: true },
    fields: [["from", "Start level (%)", 1, 100, 1], ["to", "End level (%)", 1, 100, 1], ["keepalive", "Re-pump every 2 s", "bool"]],
    help: "Runs the pump. Direct: the pump stops at the end of the clip and the vacuum holds. Intiface: the pump keeps going until the next release (max 12.75 s)." },
  hold: { lane: "suction", name: "Hold", color: "#138a7d", dur: 1500, p: { close: false }, direct: true,
    fields: [["close", "Also shut the valve (0x1402 00 04)", "bool"]],
    help: "Pump off, valve shut: the vacuum stays. Intiface can't do this; the pump just carries on." },
  release: { lane: "suction", name: "Release", color: "#c0392b", dur: 1500, p: { openMs: 0, intensity: 255, close: true },
    fields: [["openMs", "Valve open (ms, 0 = whole clip)", 0, 5000, 50], ["intensity", "Valve opening (1–255)", 1, 255, 1],
      ["close", "Shut the valve at the end of the clip", "bool"]],
    help: "Pump off and the valve open for the length of the clip (Direct). Intiface: pump off plus a full release." },
  stage: { lane: "suction", name: "Staged release", color: "#d9822b", dur: 3000, p: { steps: 3, vent: 100, intensity: 255 }, direct: true,
    fields: [["steps", "Steps", 1, 20, 1], ["vent", "Vent per step (ms)", 50, 1000, 50], ["intensity", "Valve opening (1–255)", 1, 255, 1]],
    help: "Short valve bursts spread over the clip, to let the vacuum out a bit at a time. The bench test (PB-2) says whether bursts this short vent only part of it. Intiface: one full release." },
  smotion: { lane: "suction", name: "Follow motion", color: "#8e44ad", dur: 20000, p: { rel: 15, hold: 35, min: 40, max: 80 }, fields: AMOUNT_FIELDS,
    help: "Suction follows the Motion tab's signal: low = release, middle = hold, high = pump." },
  scurve: { lane: "suction", name: "Curve", color: "#6c5b7b", dur: 10000, p: { rel: 10, hold: 20, min: 30, max: 80, invert: false, points: [] },
    fields: [...AMOUNT_FIELDS, ["invert", "Invert (funscripts: pos 0 = full suction)", "bool"]],
    help: "A recorded motion passage or an imported funscript, mapped like Follow motion. Repeats if the clip is longer than the curve." },
  rest: { lane: "any", name: "Nothing", color: "#4a505a", dur: 1000, p: {}, fields: [],
    help: "Sends nothing. On Vibration the motors are off. On Suction whatever came before carries on: in Direct the pump slices have ended, so the vacuum holds. Use it for space, for example at the end of a loop." },
  vibe: { lane: "vibe", name: "Vibrate", color: "#27946b", dur: 3000, p: { shape: "steady", lo: 0, hi: 60, rate: 1, duty: 50, motors: "both", phase: 180 },
    fields: [["shape", "Shape", "select", VIBE_SHAPES], ["lo", "Low (%)", 0, 100, 1], ["hi", "High (%)", 0, 100, 1], ["rate", "Rate (Hz)", 0.1, 8, 0.1],
      ["duty", "Pulse on-time (%)", 5, 95, 5], ["fresh", "Never repeats", "bool"], ["motors", "Motors", "select", MOTORS], ["phase", "Motor 2 offset (°)", 0, 360, 15]],
    help: "Only the settings that change the chosen shape are shown." },
  vmotion: { lane: "vibe", name: "Follow motion", color: "#8e44ad", dur: 20000, p: { lo: 15, hi: 90, motors: "both" },
    fields: [["lo", "At no motion (%)", 0, 100, 1], ["hi", "At full motion (%)", 0, 100, 1], ["motors", "Motors", "select", MOTORS.slice(0, 3)]],
    help: "Vibration follows the Motion tab's signal." },
  vcurve: { lane: "vibe", name: "Curve", color: "#6c5b7b", dur: 10000, p: { lo: 0, hi: 100, invert: false, motors: "both", points: [] },
    fields: [["lo", "Low (%)", 0, 100, 1], ["hi", "High (%)", 0, 100, 1], ["invert", "Invert", "bool"], ["motors", "Motors", "select", MOTORS.slice(0, 3)]],
    help: "A recorded motion passage or an imported funscript." },
};
const PALETTE = [
  ["suction", "Suck", "suck", { from: 50, to: 50 }],
  ["suction", "Suck ramp", "suck", { from: 35, to: 75 }, 3000],
  ["suction", "Hold", "hold"],
  ["suction", "Release", "release"],
  ["suction", "Staged release", "stage"],
  ["suction", "Follow motion", "smotion"],
  ["suction", "Nothing", "rest"],
  ["vibe", "Steady", "vibe", { shape: "steady", hi: 60 }],
  ["vibe", "Ramp up", "vibe", { shape: "ramp", lo: 10, hi: 90 }],
  ["vibe", "Wave", "vibe", { shape: "wave", lo: 20, hi: 90, rate: 0.5 }, 4000],
  ["vibe", "Pulse", "vibe", { shape: "pulse", lo: 0, hi: 85, rate: 2 }],
  ["vibe", "Heartbeat", "vibe", { shape: "heartbeat", lo: 0, hi: 90, rate: 1.1 }, 4000],
  ["vibe", "Random", "vibe", { shape: "random", lo: 20, hi: 90, rate: 2 }, 4000],
  ["vibe", "Alternate", "vibe", { shape: "pulse", lo: 0, hi: 80, rate: 1, motors: "offset", phase: 180 }, 4000],
  ["vibe", "Follow motion", "vmotion"],
  ["vibe", "Nothing", "rest"],
];

// Clips that exist on both lanes: a palette item dropped on the other lane becomes that lane's version.
const TWIN = { smotion: "vmotion", vmotion: "smotion", scurve: "vcurve", vcurve: "scurve", rest: "rest" };
const twinIndex = (i, lane) => { const [, , type] = PALETTE[i]; return PALETTE.findIndex(([l, , t]) => l === lane && t === TWIN[type]); };

// ---- clip maths (shared by playback and the clip drawings, so what you see is what plays)
const frac = (x) => x - Math.floor(x);
const hash1 = (n) => frac(Math.sin(n * 127.1 + 311.7) * 43758.5453);
const vnoise = (x) => { const i = Math.floor(x), f = x - i, u = f * f * (3 - 2 * f); return hash1(i) * (1 - u) + hash1(i + 1) * u; };
const bump = (f, c, w) => Math.max(0, 1 - Math.abs(f - c) / w);
function shapeAt(p, t, dur, shift = 0) {
  const x = (t / 1000) * Math.max(0.05, p.rate) + shift, f = frac(x);
  switch (p.shape) {
    case "ramp": return clamp(t / dur, 0, 1);
    case "rampdown": return clamp(1 - t / dur, 0, 1);
    case "wave": return 0.5 - 0.5 * Math.cos(2 * Math.PI * x);
    case "pulse": return f < p.duty / 100 ? 1 : 0;
    case "saw": return f;
    case "heartbeat": return Math.max(bump(f, 0.08, 0.08), 0.75 * bump(f, 0.3, 0.08));
    case "random": return vnoise(x);
    default: return 1;
  }
}
const split = (m, v) => (m === "m1" ? [v, 0] : m === "m2" ? [0, v] : [v, v]);
function curveAt(pts, t) {
  if (!pts || !pts.length) return 0;
  const L = pts[pts.length - 1][0] || 1; t = t % (L + 1);
  let lo = 0, hi = pts.length - 1;
  if (t <= pts[0][0]) return pts[0][1];
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (pts[m][0] <= t) lo = m; else hi = m; }
  const a = pts[lo], b = pts[hi]; if (t >= b[0]) return b[1];
  return a[1] + (b[1] - a[1]) * (t - a[0]) / Math.max(1, b[0] - a[0]);
}
// "Never repeats" reads the random curve at the running clock instead of the clip's own time, from a start that
// differs on every page load. So it also carries on smoothly when a loop comes round. Drawings (live = false) don't.
const FRESH0 = Math.random() * 1e7;
function vibeAt(c, t, live = true) {
  if (c.type === "rest") return [0, 0];
  const p = c.p, lv = (u) => (p.lo + (p.hi - p.lo) * u) / 100;
  if (c.type === "vibe") {
    if (live && p.fresh && p.shape === "random") t = performance.now() + FRESH0;
    const a = lv(shapeAt(p, t, c.dur));
    return p.motors === "offset" ? [a, lv(shapeAt(p, t, c.dur, -p.phase / 360))] : split(p.motors, a);
  }
  if (c.type === "vmotion") return split(p.motors, lv(live ? motion.value() : vnoise(t / 400)));
  let u = curveAt(p.points, t); if (p.invert) u = 1 - u;
  return split(p.motors, lv(u));
}
// Rough suction picture for the clip drawing (0..1). Not a vacuum model.
function suckShape(c, t) {
  const p = c.p, x = t / c.dur;
  if (c.type === "rest") return 0;
  if (c.type === "suck") return (p.from + (p.to - p.from) * x) / 100;
  if (c.type === "hold") return 0.5;
  if (c.type === "release") return 0.5 * Math.exp(-x * 6);
  if (c.type === "stage") return 0.6 * (1 - Math.min(p.steps, Math.floor(x * p.steps) + 1) / (p.steps + 0.5));
  if (c.type === "smotion") return vnoise(t / 500);
  let u = curveAt(p.points, t); if (p.invert) u = 1 - u; return u;
}

// ---- the timeline
const timeline = {
  seq: null, playing: false, pos: 0, startAt: 0, timer: null, lane: {}, sel: null, zoom: 60,
  hist: [], fut: [], saveT: null,

  init() {
    this.renderPalette();
    const saved = localStorage.getItem("kiiroo.timeline.v1");
    try { this.seq = saved ? JSON.parse(saved) : null; } catch (_) { this.seq = null; }
    if (!this.seq || !Array.isArray(this.seq.clips)) this.seq = PRESETS[0].make();
    this.upgrade(); this.fitLength();
    this.zoom = +localStorage.getItem("kiiroo.zoom") || 60;
    $("tlZoom").value = this.zoom;
    for (const [title, wanted] of [["Basics", false], ["More unusual", true]]) {
      $("tlPreset").insertAdjacentHTML("beforeend", `<optgroup label="${title}">` +
        PRESETS.map((pr, i) => (!!pr.about === wanted ? `<option value="${i}">${pr.name}</option>` : "")).join("") + `</optgroup>`);
    }
    this.bind();
    this.render();
  },
  newId: () => Math.random().toString(36).slice(2, 9),
  mk(lane, type, start, dur, p = {}) {
    const T = CLIP[type];
    return { id: this.newId(), lane, type, start, dur: dur || T.dur, p: { ...structuredClone(T.p), ...p } };
  },

  // ---- history and persistence
  snapshot() { return JSON.stringify(this.seq); },
  commit(before, edit = true) {
    if (before === this.snapshot()) return;
    if (edit) delete this.seq.wild;   // an edited timeline is kept as it is, not remade on the next loop
    this.hist.push(before); if (this.hist.length > 200) this.hist.shift(); this.fut = [];
    this.persist();
  },
  // Every tab on this page shares one saved timeline, so a second tab (or a reload of an older one)
  // can overwrite it. Keep recent versions too: a new entry at most once a minute, last 30 kept.
  persist() {
    clearTimeout(this.saveT);
    this.saveT = setTimeout(() => {
      const snap = this.snapshot();
      localStorage.setItem("kiiroo.timeline.v1", snap);
      let list = []; try { list = JSON.parse(localStorage.getItem("kiiroo.timeline.autosaves") || "[]"); } catch (_) {}
      if (list[0] && list[0].seq === snap) return;
      const entry = { at: Date.now(), seq: snap };
      if (list[0] && Date.now() - list[0].at < 60000) list[0] = entry; else list.unshift(entry);
      localStorage.setItem("kiiroo.timeline.autosaves", JSON.stringify(list.slice(0, 30)));
    }, 300);
  },
  fillRecent() {
    let list = []; try { list = JSON.parse(localStorage.getItem("kiiroo.timeline.autosaves") || "[]"); } catch (_) {}
    $("tlRecent").innerHTML = `<option value="">Recent…</option>` + list.map((e, i) => {
      const s = JSON.parse(e.seq), d = new Date(e.at);
      return `<option value="${i}">${d.toLocaleDateString(undefined, { day: "numeric", month: "short" })} ${d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })} · ${s.clips.length} clips · ${(s.length / 1000).toFixed(1)} s</option>`;
    }).join("");
  },
  mutate(fn) { const b = this.snapshot(); fn(); this.fitLength(); this.commit(b); this.render(); },
  undo() { if (!this.hist.length) return; this.fut.push(this.snapshot()); this.seq = JSON.parse(this.hist.pop()); this.afterLoad(); },
  redo() { if (!this.fut.length) return; this.hist.push(this.snapshot()); this.seq = JSON.parse(this.fut.pop()); this.afterLoad(); },
  // Clips saved before a setting existed get its default.
  upgrade() { this.seq.clips = this.seq.clips.filter((c) => CLIP[c.type]); for (const c of this.seq.clips) c.p = { ...structuredClone(CLIP[c.type].p), ...c.p }; },
  afterLoad() { this.upgrade(); if (this.sel && !this.find(this.sel)) this.sel = null; this.reenter(); this.persist(); this.render(); },
  load(seq) { const b = this.snapshot(); this.seq = seq; this.upgrade(); this.sel = null; this.reenter(); this.fitLength(); this.commit(b, false); this.render(); },
  find(id) { return this.seq.clips.find((c) => c.id === id); },
  laneClips(lane, exceptId) { return this.seq.clips.filter((c) => c.lane === lane && c.id !== exceptId).sort((a, b) => a.start - b.start); },
  // The loop ends where the last clip ends (add a Nothing clip for space at the end).
  fitLength() { this.seq.length = Math.max(1000, ...this.seq.clips.map((c) => c.start + c.dur)); },
  snap(ms) { const s = +$("tlSnap").value; return Math.max(0, s ? Math.round(ms / s) * s : Math.round(ms / 10) * 10); },

  // Put a clip at `start` without overlapping its lane: slide it past clips in the way, and shrink
  // it to fit a gap if that leaves at least 300 ms.
  place(c) {
    const others = this.laneClips(c.lane, c.id);
    for (let guard = 0; guard < 100; guard++) {
      const hit = others.find((o) => c.start < o.start + o.dur && o.start < c.start + c.dur);
      if (!hit) break;
      if (c.start >= hit.start) c.start = hit.start + hit.dur;
      else if (hit.start - c.start >= 300) c.dur = hit.start - c.start;
      else c.start = hit.start + hit.dur;
    }
    return c;
  },
  add(lane, type, start, dur, p) {
    const c = this.place(this.mk(lane, type, this.snap(start), dur, p));
    this.mutate(() => this.seq.clips.push(c)); this.select(c.id);
    return c;
  },
  laneEnd(lane) { return Math.max(0, ...this.laneClips(lane).map((c) => c.start + c.dur)); },
  del(id) { this.mutate(() => { this.seq.clips = this.seq.clips.filter((c) => c.id !== id); }); if (this.sel === id) this.select(null); },
  dup(id) {
    const c = this.find(id); if (!c) return;
    const d = this.place({ ...structuredClone(c), id: this.newId(), start: c.start + c.dur });
    this.mutate(() => this.seq.clips.push(d)); this.select(d.id);
  },
  addCurve(lane, points) {
    if (points.length < 2) return;
    const t0 = points[0][0], pts = points.map(([t, v]) => [Math.round(t - t0), +v.toFixed(3)]);
    const dur = Math.max(500, pts[pts.length - 1][0]);
    this.add(lane, lane === "suction" ? "scurve" : "vcurve", this.laneEnd(lane), dur, { points: pts });
    log("timeline", `curve clip added to ${lane}: ${(dur / 1000).toFixed(1)} s, ${pts.length} points`);
  },

  // "Never repeats" for a preset that can make itself up (make(rnd)): seq.wild is set, and every loop gets a new
  // version. Not while a clip is selected, so it never changes under someone's hands; editing a clip ends it.
  setWild(on) {
    const pr = PRESETS.find((x) => x.wild && x.name === this.presetName()); if (!pr) return;
    this.load(on ? { ...pr.make(Math.random), preset: pr.name, wild: true } : { ...pr.make(), preset: pr.name });
    this.wildPlayed = false; log("timeline", `${pr.name}: never repeats ${on ? "on" : "off"}`);
  },
  rewild() {
    const pr = this.seq.wild && !this.sel && PRESETS.find((x) => x.wild && x.name === this.seq.preset); if (!pr) return;
    this.seq = { ...pr.make(Math.random), preset: pr.name, wild: true };   // outside undo: nobody made this change
    this.upgrade(); this.fitLength(); this.persist(); this.render();
  },
  presetName() { return PRESETS[$("tlPreset").value]?.name || this.seq.preset; },

  // ---- playback
  play() {
    if (this.playing) return;
    if (!drive.hasPB() && !drive.hasPS()) log("timeline", "no device connected: playing silently (use Connect devices)");
    this.playing = true; this.lane = {};
    if (this.pos >= this.seq.length) this.pos = 0;
    if (!this.pos && this.wildPlayed) this.rewild();
    this.wildPlayed = true;
    this.startAt = performance.now() - this.pos;
    this.timer = every(50, () => this.tick());
    $("tlPlay").textContent = "❚❚ Pause"; log("timeline", "play");
  },
  pause(why = "pause") {
    if (!this.playing) return;
    this.halt(); drive.stop("timeline " + why); log("timeline", why);
  },
  stop() { const was = this.playing; this.halt(); this.pos = 0; this.drawHead(); if (was) drive.stop("timeline stop"); },
  halt() { this.playing = false; if (this.timer) cancelEvery(this.timer); this.timer = null; this.lane = {}; $("tlPlay").textContent = "▶ Play"; },
  seek(ms) { this.pos = clamp(ms, 0, this.seq.length); this.reenter(); if (this.playing) this.startAt = performance.now() - this.pos; this.drawHead(); },
  tick() {
    if (!this.playing) return;
    const L = this.seq.length;
    let pos = performance.now() - this.startAt;
    if (pos >= L) {
      if (!$("tlLoop").checked) { this.pos = L; this.pause("end"); this.pos = 0; this.drawHead(); return; }
      const n = Math.floor(pos / L); this.startAt += n * L; pos -= n * L;
      this.exitAll(); this.rewild();
      this.reenter();   // clips re-enter on every loop
    }
    this.pos = pos;
    for (const ln of LANES) this.runLane(ln.id, pos);
    this.drawHead(true);
  },
  // Forget which clips are running so they start again (loop, seek, undo, load). While playing, a stand-in
  // vibration clip makes the next tick stop the motors if no clip covers the new position.
  reenter() { this.lane = this.playing ? { vibe: { cur: { id: "none" }, st: {} } } : {}; },
  // Leaving a clip: a release can shut the valve behind it.
  exitClip(old) { if (old && old.type === "release" && old.p.close) drive.closeValve("release clip end: shut valve"); },
  exitAll() { for (const L of Object.values(this.lane)) this.exitClip(L.cur); },
  runLane(id, pos) {
    const L = this.lane[id] || (this.lane[id] = { cur: null, st: {} });
    const c = this.seq.clips.find((x) => x.lane === id && pos >= x.start && pos < x.start + x.dur) || null;
    if ((c && c.id) !== (L.cur && L.cur.id)) {
      this.exitClip(L.cur);
      if (!c && L.cur && id === "vibe") drive.vibe(0, 0, true);
      L.cur = c; L.st = { first: true, at: 0 };
    }
    if (!c) return;
    const t = pos - c.start, st = L.st, first = st.first, now = performance.now(), p = c.p;
    st.first = false;
    if (id === "vibe") { const [a, b] = vibeAt(c, t); drive.vibe(a, b, first); return; }
    switch (c.type) {
      case "suck": {
        const lvl = (p.from + (p.to - p.from) * t / c.dur) / 100, left = c.dur - t;
        if (drive.backend === "direct") {
          // Short pump slices that end with the clip: the device stops itself if the page dies.
          if (first || now - st.at >= 450) { drive.pump(lvl, Math.min(left, 700), first ? `suck ${Math.round(lvl * 100)}%` : ""); st.at = now; }
        } else if (first || lvl > st.lvl + 0.03 || (p.keepalive && now - st.at >= 2000)) {
          drive.pump(lvl, left, first ? `suck ${Math.round(lvl * 100)}%` : ""); st.at = now; st.lvl = lvl;
        }
        break;
      }
      case "hold": if (first) { if (p.close) drive.closeValve("hold: shut valve"); drive.hold("timeline hold"); } break;
      case "release": if (first) drive.release("timeline release", p.openMs || c.dur, p.intensity); break;
      case "stage": {
        st.k = st.k || 0;
        while (st.k < p.steps && t >= st.k * c.dur / p.steps) { st.k++; drive.release(`staged release ${st.k}/${p.steps}`, p.vent, p.intensity, true); }
        break;
      }
      case "smotion": suctionFromAmount(motion.value(), p, st, "motion"); break;
      case "scurve": { let u = curveAt(p.points, t); if (p.invert) u = 1 - u; suctionFromAmount(u, p, st, "curve"); break; }
    }
  },

  // ---- drawing
  px(ms) { return ms / 1000 * this.zoom; },
  // Longest time under suction before a release clip, in ms. Infinity: the loop never releases.
  // Follow motion and Curve clips release by themselves, at times that can't be known, so they end the count.
  suctionRun() {
    const L = this.seq.length, loop = $("tlLoop").checked, clips = this.laneClips("suction");
    let from = null, max = 0;
    for (let n = 0; n < (loop ? 2 : 1); n++) for (const c of clips) {
      const t = n * L + c.start, ends = ["release", "smotion", "scurve"].includes(c.type) || (c.type === "stage" && drive.backend === "intiface");
      if (c.type === "suck" && from === null) from = t;
      if (ends && from !== null) { max = Math.max(max, t - from); from = null; }
    }
    if (from !== null) max = loop ? max || Infinity : Math.max(max, L - from);   // not looping: the end of the timeline releases
    return max;
  },
  warn() {
    const run = this.suctionRun(), limit = $("suckLimit").checked, auto = $("autoRel").checked || drive.backend !== "direct", lim = num("autoRelS", 5), s = (run / 1000).toFixed(1);
    const text = limit && run > lim * 1000 ? `${run === Infinity ? "This loop never releases the suction" : `Suction lasts ${s} s here before a release`}, so the ${lim} s limit ${auto ? "releases it early and pauses it" : "stops the pump early, and the suction stays until a release"}. Shorten it, add a release, or click the label under Suction to change the limit.`
      : !limit && run === Infinity ? "This loop never releases the suction, and there is no time limit: it stays on until you stop it." : "";
    if ($("tlWarn").textContent !== text) $("tlWarn").textContent = text;
    $("tlWarn").hidden = !text;
  },
  // The Presets menu shows which preset is loaded. The name is kept in the timeline (seq.preset), so undo, reload
  // and saved files keep it. Once edited, the name moves to the menu's empty first entry: the preset itself is then
  // not the selected one, so picking it again loads it afresh.
  showPreset() {
    const key = (clips) => JSON.stringify(clips.map((c) => [c.lane, c.type, c.start, c.dur, c.p]).sort((a, b) => (a[0] === b[0] ? a[2] - b[2] : a[0] < b[0] ? -1 : 1)));
    this.presetKeys = this.presetKeys || PRESETS.map((p) => key(p.make().clips));   // presets never change while the page is open
    const now = key(this.seq.clips), same = this.seq.wild ? PRESETS.findIndex((p) => p.name === this.seq.preset) : this.presetKeys.indexOf(now);
    const name = same < 0 && PRESETS.some((p) => p.name === this.seq.preset) ? this.seq.preset : "", el = $("tlPreset");
    el.options[0].textContent = name ? `Edited: ${name}` : "Presets…";
    el.value = same < 0 ? "" : String(same);
    el.title = same < 0 ? el.options[0].textContent : PRESETS[same].name;
  },
  render() {
    this.warn(); this.showPreset();
    const inner = $("tlInner"), W = Math.max(this.px(this.seq.length) + 200, $("tlScroll").clientWidth);
    inner.style.width = W + "px";
    $("tlEnd").style.left = this.px(this.seq.length) + "px";
    this.renderRuler(W);
    for (const ln of LANES) {
      const el = inner.querySelector(`.lane[data-lane="${ln.id}"]`);
      el.style.backgroundSize = `${this.zoom}px 100%`;
      el.querySelectorAll(".clip").forEach((x) => x.remove());
      for (const c of this.laneClips(ln.id)) el.appendChild(this.clipEl(c));
    }
    this.drawHead();
    this.renderInspector();
  },
  renderRuler(W) {
    const r = $("tlRuler"); r.innerHTML = "";
    const step = this.zoom >= 80 ? 1 : this.zoom >= 30 ? 2 : this.zoom >= 15 ? 5 : 10;
    for (let s = 0; this.px(s * 1000) < W; s += step) {
      const t = document.createElement("span"); t.style.left = this.px(s * 1000) + "px";
      t.textContent = s >= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : s + "s"; r.appendChild(t);
    }
  },
  path(c) {
    const n = 80, pts = [], pts2 = [];
    for (let i = 0; i <= n; i++) {
      const t = c.dur * i / n;
      if (c.lane === "vibe") { const [a, b] = vibeAt(c, t, false); pts.push([i / n * 100, 100 - a * 92]); pts2.push([i / n * 100, 100 - b * 92]); }
      else pts.push([i / n * 100, 100 - suckShape(c, t) * 92]);
    }
    const d = (P) => "M0,100 " + P.map(([x, y]) => `L${x.toFixed(1)},${y.toFixed(1)}`).join(" ") + " L100,100 Z";
    const two = c.lane === "vibe" && pts2.some((q, i) => Math.abs(q[1] - pts[i][1]) > 0.5);
    return `<path d="${d(pts)}" fill="rgba(255,255,255,.22)" stroke="rgba(255,255,255,.8)" stroke-width="1" vector-effect="non-scaling-stroke"/>` +
      (two ? `<path d="${d(pts2)}" fill="none" stroke="rgba(255,230,140,.9)" stroke-width="1" stroke-dasharray="3 2" vector-effect="non-scaling-stroke"/>` : "");
  },
  label(c) {
    const p = c.p, T = CLIP[c.type];
    if (c.type === "suck") return p.from === p.to ? `Suck ${p.from}%` : `Suck ${p.from}→${p.to}%`;
    if (c.type === "stage") return `Staged ×${p.steps}`;
    if (c.type === "vibe") return `${VIBE_SHAPES.find((s) => s[0] === p.shape)[1]} ${p.shape === "steady" ? p.hi : p.lo + "–" + p.hi}%`;
    return T.name;
  },
  clipEl(c) {
    const T = CLIP[c.type], el = document.createElement("div");
    el.className = "clip" + (c.id === this.sel ? " sel" : "");
    el.dataset.id = c.id;
    el.style.left = this.px(c.start) + "px"; el.style.width = Math.max(6, this.px(c.dur)) + "px"; el.style.background = c.type === "rest" ? "repeating-linear-gradient(45deg,#3a3f48 0 6px,#30353d 6px 12px)" : T.color;
    const warn = T.direct && drive.backend === "intiface";
    el.title = `${T.name}: ${(c.start / 1000).toFixed(2)}–${((c.start + c.dur) / 1000).toFixed(2)} s` + (warn ? "\nIntiface output can't do this faithfully: see the inspector." : "");
    el.innerHTML = `<svg viewBox="0 0 100 100" preserveAspectRatio="none">${this.path(c)}</svg><span class="cl">${warn ? "⚠ " : ""}${this.label(c)}</span><div class="h l"></div><div class="h r"></div>`;
    el.onpointerdown = (e) => this.grab(e, c, el);
    return el;
  },
  drawHead(follow = false) {
    const x = this.px(this.pos);
    $("tlHead").style.left = x + "px";
    $("tlTime").textContent = `${(this.pos / 1000).toFixed(1)} / ${(this.seq.length / 1000).toFixed(1)} s`;
    if (follow && !document.hidden) {
      const sc = $("tlScroll");
      if (x > sc.scrollLeft + sc.clientWidth - 40 || x < sc.scrollLeft) sc.scrollLeft = Math.max(0, x - 40);
    }
  },

  // ---- editing by mouse
  grab(e, c, el) {
    if (e.button !== 0) return;
    e.stopPropagation(); e.preventDefault();
    this.select(c.id);
    el = $("tlInner").querySelector(`.clip[data-id="${c.id}"]`);
    const mode = e.target.classList.contains("l") ? "l" : e.target.classList.contains("r") ? "r" : "move";
    const before = this.snapshot(), x0 = e.clientX, s0 = c.start, e0 = c.start + c.dur;
    const others = this.laneClips(c.lane, c.id);
    const prev = others.filter((o) => o.start < s0).pop(), next = others.find((o) => o.start >= s0);
    const lo = prev ? prev.start + prev.dur : 0, hi = next ? next.start : Infinity;
    const y0 = e.clientY, box = $("tlScroll").getBoundingClientRect();   // the whole timeline: ruler plus both lanes
    let doomed = false, tag = null;   // tag: floating "release to delete" label (the clip itself is clipped by the timeline box)
    // Dropped on top of other clips: rearrange (Premiere-style). The gap the clip leaves closes, it goes
    // before or after the clip under the pointer (left or right half), and everything after moves along.
    const overlap = (o, s) => Math.max(0, Math.min(s + c.dur, o.start + o.dur) - Math.max(s, o.start));
    const target = (s, pt) => {
      const hits = others.filter((o) => overlap(o, s) > 0); if (!hits.length) return null;
      const X = hits.find((o) => pt >= o.start && pt < o.start + o.dur) || hits.reduce((a, b) => (overlap(a, s) >= overlap(b, s) ? a : b));
      return { X, before: pt < X.start + X.dur / 2 };
    };
    const mark = $("tlMark"); let tgt = null;
    el.setPointerCapture(e.pointerId);
    el.onpointermove = (m) => {
      const dx = (m.clientX - x0) / this.zoom * 1000;
      if (mode === "move") {
        // Dragged above the ruler or below the timeline: release to delete. Crossing the other lane doesn't
        // count (the clip stays in its own lane), and sideways never deletes, so a clip can be pulled past
        // the visible edge to move it later in the loop.
        const out = m.clientY < box.top - 10 || m.clientY > box.bottom + 10;
        if (out !== doomed) { doomed = out; el.classList.toggle("doomed", out); }
        if (out && !tag) { tag = document.createElement("div"); tag.className = "dragdel"; tag.textContent = `🗑 Release to delete ${CLIP[c.type].name}`; document.body.appendChild(tag); }
        if (tag) { tag.style.display = out ? "block" : "none"; tag.style.left = m.clientX + 14 + "px"; tag.style.top = m.clientY + 10 + "px"; }
        el.style.transform = out ? "" : `translateY(${clamp(m.clientY - y0, -20, 20)}px)`;
        if (doomed) { mark.style.display = "none"; el.classList.remove("rearrange"); tgt = null; return; }
      }
      if (mode === "move") {
        c.start = Math.max(0, this.snap(s0 + dx));
        tgt = target(c.start, (m.clientX - $("tlInner").getBoundingClientRect().left) / this.zoom * 1000);
        el.classList.toggle("rearrange", !!tgt);
        if (tgt) { const lb = el.parentElement; mark.style.display = "block"; mark.style.left = this.px(tgt.before ? tgt.X.start : tgt.X.start + tgt.X.dur) - 2 + "px"; mark.style.top = lb.offsetTop + "px"; mark.style.height = lb.offsetHeight + "px"; }
        else mark.style.display = "none";
      }
      else if (mode === "r") c.dur = clamp(this.snap(e0 + dx), s0 + 100, hi) - s0;
      else { c.start = clamp(this.snap(s0 + dx), lo, e0 - 100); c.dur = e0 - c.start; }
      el.style.left = this.px(c.start) + "px"; el.style.width = Math.max(6, this.px(c.dur)) + "px";
      if (mode !== "move") el.querySelector("svg").innerHTML = this.path(c);
    };
    el.onpointerup = () => {
      el.onpointermove = el.onpointerup = null;
      if (tag) tag.remove();
      mark.style.display = "none";
      if (doomed) { c.start = s0; c.dur = e0 - s0; this.del(c.id); log("timeline", `deleted ${CLIP[c.type].name} (dragged off)`); return; }
      if (mode === "move" && tgt) {
        const d = c.dur;
        for (const o of others) if (o.start >= e0 - 1) o.start -= d;          // close the hole it left
        const at = tgt.before ? tgt.X.start : tgt.X.start + tgt.X.dur;
        for (const o of others) if (o.start >= at - 1) o.start += d;           // open room where it goes
        c.start = at;
        log("timeline", `moved ${CLIP[c.type].name} ${tgt.before ? "before" : "after"} ${CLIP[tgt.X.type].name}`);
      }
      this.fitLength(); this.commit(before); this.render();
    };
  },
  select(id) {
    this.sel = id;
    if (id || this.tpl) { this.tpl = null; document.querySelectorAll(".chip.on").forEach((x) => x.classList.remove("on")); }
    $("tlInner").querySelectorAll(".clip").forEach((x) => x.classList.toggle("sel", x.dataset.id === id));
    this.renderInspector();
  },

  // ---- palette and drop
  // Palette defaults can be edited (click an item): the edits are kept per item in localStorage.
  tpl: null,
  overrides() { try { return JSON.parse(localStorage.getItem("kiiroo.palette.v1") || "{}"); } catch (_) { return {}; } },
  item(i) {
    const [lane, name, type, p, dur] = PALETTE[i], o = this.overrides()[`${lane}:${name}`];
    return { lane, name, type, dur: (o && o.dur) || dur || CLIP[type].dur, p: { ...structuredClone(CLIP[type].p), ...(p || {}), ...((o && o.p) || {}) }, edited: !!o };
  },
  showTpl(i) {
    const it = this.item(i);
    this.sel = null; $("tlInner").querySelectorAll(".clip.sel").forEach((x) => x.classList.remove("sel"));
    this.tpl = { i, c: { id: "tpl", lane: it.lane, type: it.type, start: 0, dur: it.dur, p: it.p } };
    document.querySelectorAll(".chip").forEach((x) => x.classList.toggle("on", +x.dataset.i === i));
    this.renderInspector();
  },
  saveTpl(reset = false) {
    const [lane, name] = PALETTE[this.tpl.i], o = this.overrides();
    if (reset) delete o[`${lane}:${name}`]; else o[`${lane}:${name}`] = { p: this.tpl.c.p, dur: this.tpl.c.dur };
    localStorage.setItem("kiiroo.palette.v1", JSON.stringify(o));
    this.renderPalette();
  },
  renderPalette() {
    const box = $("palette"); box.innerHTML = "";
    for (const ln of LANES) {
      box.insertAdjacentHTML("beforeend", `<h4>${ln.name} <span class="small">${ln.dev}</span></h4>`);
      PALETTE.forEach(([lane, name, type], i) => {
        if (lane !== ln.id) return;
        const it = this.item(i), chip = document.createElement("div");
        chip.className = "chip" + (this.tpl && this.tpl.i === i ? " on" : ""); chip.dataset.i = i; chip.draggable = true; chip.style.borderLeftColor = CLIP[type].color;
        chip.innerHTML = `<span>${name}${it.edited ? " •" : ""}</span>` + (lane === "vibe" ? this.clipSpark({ lane, type, dur: it.dur, p: it.p }) : "");
        chip.title = CLIP[type].help + "\n\nClick to see or change its defaults. Drag onto the lane, or double-click to add at the end." + (it.edited ? "\n• defaults changed" : "");
        chip.ondragstart = (e) => {
          e.dataTransfer.setData("text/x-kiiroo-" + lane, String(i));
          for (const other of LANES) if (other.id !== lane && twinIndex(i, other.id) >= 0) e.dataTransfer.setData("text/x-kiiroo-" + other.id, String(twinIndex(i, other.id)));
          e.dataTransfer.effectAllowed = "copy";
        };
        chip.onclick = () => this.showTpl(i);
        chip.ondblclick = () => { const x = this.item(i); this.add(lane, type, this.laneEnd(lane), x.dur, x.p); };
        box.appendChild(chip);
      });
    }
  },
  bindLane(el) {
    const lane = el.dataset.lane, type = "text/x-kiiroo-" + lane, ghost = el.querySelector(".ghost");
    const tAt = (e) => this.snap((e.clientX - el.getBoundingClientRect().left) / this.zoom * 1000);
    el.ondragover = (e) => {
      if (!e.dataTransfer.types.includes(type)) return;
      e.preventDefault(); e.dataTransfer.dropEffect = "copy";
      ghost.style.display = "block"; ghost.style.left = this.px(tAt(e)) + "px"; ghost.style.width = this.px(2000) + "px";
    };
    el.ondragleave = () => { ghost.style.display = "none"; };
    el.ondrop = (e) => {
      ghost.style.display = "none";
      const i = e.dataTransfer.getData(type); if (i === "") return;
      e.preventDefault();
      const it = this.item(+i);
      this.add(lane, it.type, tAt(e), it.dur, it.p);
    };
    el.onpointerdown = (e) => { if (e.target === el) this.select(null); };
  },

  // ---- inspector
  // Small picture of a vibration shape, for the shape picker (fixed rate so shapes are recognisable).
  spark(shape, w = 64, h = 16) {
    const p = { shape, rate: 1.5, duty: 50 }, n = 64, pts = [];
    for (let i = 0; i <= n; i++) pts.push(`${(i / n * w).toFixed(1)},${(h - 1 - shapeAt(p, 2000 * i / n, 2000) * (h - 2)).toFixed(1)}`);
    return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><polyline points="${pts.join(" ")}"/></svg>`;
  },
  // Sparkline of what a clip will do over its length (motor 2 dashed when it differs).
  clipSpark(c, w = 46, h = 16) {
    const n = 60, A = [], B = [];
    for (let i = 0; i <= n; i++) { const [a, b] = vibeAt(c, c.dur * i / n, false), x = (i / n * w).toFixed(1); A.push(`${x},${(h - 1 - a * (h - 2)).toFixed(1)}`); B.push(`${x},${(h - 1 - b * (h - 2)).toFixed(1)}`); }
    const two = A.some((v, i) => v !== B[i]);
    return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><polyline points="${A.join(" ")}"/>${two ? `<polyline class="m2" points="${B.join(" ")}"/>` : ""}</svg>`;
  },
  // The clip's resulting output over its whole length: motor 1 filled, motor 2 dashed when it differs.
  // Follow motion clips: how the motion signal (x) maps to output (y), rather than a made-up waveform.
  mapping(c) {
    const W = 300, H = 110, top = 8, bot = 22, left = 30, ph = H - top - bot, pw = W - left - 6, p = c.p;
    const X = (u) => left + pw * u, Y = (v) => top + ph - v * ph;
    let g = "";
    for (const v of [0, 0.5, 1]) g += `<line x1="${left}" x2="${W - 6}" y1="${Y(v)}" y2="${Y(v)}" class="grid"/><text x="${left - 4}" y="${Y(v) + 3}" text-anchor="end">${v * 100}%</text>`;
    for (const u of [0, 0.5, 1]) g += `<text x="${X(u)}" y="${H - 6}" text-anchor="${u === 1 ? "end" : u ? "middle" : "start"}">${u * 100}%</text>`;
    let body, what;
    if (c.lane === "suction") {
      const rel = p.rel / 100, hold = Math.max(rel, p.hold / 100);
      body = `<rect x="${X(0)}" y="${top}" width="${X(rel) - X(0)}" height="${ph}" fill="#c0392b" fill-opacity=".25"/>` +
        `<rect x="${X(rel)}" y="${top}" width="${X(hold) - X(rel)}" height="${ph}" fill="#138a7d" fill-opacity=".25"/>` +
        `<polyline points="${X(hold)},${Y(p.min / 100)} ${X(1)},${Y(p.max / 100)}" stroke="${CLIP[c.type].color}" class="ln" stroke-width="2.4"/>` +
        (rel > 0.04 ? `<text x="${(X(0) + X(rel)) / 2}" y="${top + 12}" text-anchor="middle">release</text>` : "") +
        (hold - rel > 0.06 ? `<text x="${(X(rel) + X(hold)) / 2}" y="${top + 12}" text-anchor="middle">hold</text>` : "") +
        `<text x="${(X(hold) + X(1)) / 2}" y="${top + 12}" text-anchor="middle">pump level</text>`;
      what = "x: motion signal · y: pump level (red: valve opens, green: vacuum held)";
    } else {
      body = `<polyline points="${X(0)},${Y(p.lo / 100)} ${X(1)},${Y(p.hi / 100)}" stroke="${CLIP[c.type].color}" class="ln" stroke-width="2.4"/>`;
      what = "x: motion signal · y: vibration";
    }
    return `<svg class="wave" viewBox="0 0 ${W} ${H}">${g}${body}</svg><div class="small">${what}</div>`;
  },
  preview(c) {
    if (c.type === "smotion" || c.type === "vmotion") return this.mapping(c);
    const W = 300, H = 110, top = 8, bot = 22, left = 30, ph = H - top - bot, pw = W - left - 6;
    let cycles = 1;
    if (c.type === "vibe" && !["steady", "ramp", "rampdown"].includes(c.p.shape)) cycles = c.dur / 1000 * Math.max(0.05, c.p.rate);
    const n = Math.round(clamp(cycles * 24, 240, 2400)), A = [], B = [];
    for (let i = 0; i <= n; i++) {
      const t = c.dur * i / n, x = left + pw * i / n;
      if (c.lane === "vibe") { const [a, b] = vibeAt(c, t, false); A.push([x, a]); B.push([x, b]); } else A.push([x, suckShape(c, t)]);
    }
    const y = (v) => top + ph - v * ph, pl = (P) => P.map(([x, v]) => `${x.toFixed(1)},${y(v).toFixed(1)}`).join(" ");
    const two = c.lane === "vibe" && B.some(([, v], i) => Math.abs(v - A[i][1]) > 0.005);
    const col = CLIP[c.type].color, secs = c.dur / 1000;
    let g = "";
    for (const v of [0, 0.5, 1]) g += `<line x1="${left}" x2="${W - 6}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${left - 4}" y="${y(v) + 3}" text-anchor="end">${v * 100}%</text>`;
    const step = secs <= 2 ? 0.5 : secs <= 5 ? 1 : secs <= 20 ? 5 : secs <= 60 ? 10 : 30;
    for (let t = 0; t <= secs + 1e-9; t += step) { const x = left + pw * t / secs; g += `<line x1="${x}" x2="${x}" y1="${top}" y2="${top + ph}" class="grid"/><text x="${x}" y="${H - 6}" text-anchor="middle">${+t.toFixed(1)}s</text>`; }
    const body = `<polygon points="${left},${y(0)} ${pl(A)} ${left + pw},${y(0)}" fill="${col}" fill-opacity=".35"/><polyline points="${pl(A)}" stroke="${col}" class="ln"/>` +
      (two ? `<polyline points="${pl(B)}" class="ln m2"/>` : "");
    const what = c.type === "rest" ? "sends nothing" : c.lane === "suction" ? (c.type === "smotion" ? "suction follows the Motion signal (sketch)" : "suction level (rough picture, not measured vacuum)")
      : c.type === "vmotion" ? "follows the Motion signal (sketch)" : (c.p.fresh && c.p.shape === "random" ? "an example: it will be different every time · " : "") + (two ? "motor 1 (filled) · motor 2 (dashed)" : "both motors");
    return `<svg class="wave" viewBox="0 0 ${W} ${H}">${g}${body}</svg><div class="small">${what}</div>`;
  },
  renderInspector() {
    const box = $("insp"), tpl = !this.sel && this.tpl, c = tpl ? this.tpl.c : this.sel && this.find(this.sel);
    if (!c) {
      const pr = PRESETS.find((x) => x.about && x.name === this.presetName());
      box.innerHTML = (pr ? `<h3>${pr.name}</h3><p class="small">${pr.about}</p>` + (pr.wild ? `<div class="hintwrap"><div class="frow"><label><input type="checkbox" id="tlWild" ${this.seq.wild ? "checked" : ""}> Never repeats</label></div>
        <div class="hint">Makes up a new order, new lengths and new pauses on every loop. It waits while a clip is selected, and editing a clip switches it off.</div></div>` : "") : "") + `<h3>Inspector</h3><p class="small">Click a clip to tune it. Drag clips from the left onto a lane; drag a clip to move it,
        drag its edges to trim it. Space plays and pauses, Delete removes, ⌘D duplicates, ⌘Z undoes, ←/→ nudge.</p>
        <p class="small">Output now: <b>${drive.backend === "direct" ? "Direct BLE" : "Intiface"}</b>. ${drive.backend === "intiface"
          ? "Intiface can only pump or fully release the PowerBlow, so Hold and Staged release clips (⚠) won't behave as drawn."
          : "Direct gives the PowerBlow exact pump times, holds and partial releases."}</p>`;
      if ($("tlWild")) $("tlWild").onchange = () => this.setWild($("tlWild").checked);
      return;
    }
    const T = CLIP[c.type];
    let h = tpl ? `<h3>${PALETTE[this.tpl.i][1]} <span class="small">defaults for new ${c.lane === "suction" ? "Suction" : "Vibration"} clips</span></h3>`
      : `<h3>${T.name} <span class="small">${c.lane === "suction" ? "PowerBlow" : "PowerShot"}</span></h3>`;
    if (T.direct && drive.backend === "intiface") h += `<div class="warnbox">Intiface output can't do this faithfully. ${T.help}</div>`;
    h += `<div class="wavebox" id="inspWave">${this.preview(c)}</div>`;
    if (c.type === "smotion" || c.type === "vmotion") {
      h += `<div class="mvclip"><div class="row"><button data-act="pickwin" class="primary">Choose window to track…</button><button data-act="mvtab">Motion tab</button></div>
        <canvas id="inspMv" width="266" height="150"></canvas>
        <div class="small" id="inspMvSrc">${motion.running ? "Tracking " + motion.srcLabel : "Not tracking anything yet."} Drag on the picture to set the detection box.</div>
        <div class="row"><span class="small">Signal now</span><div class="bar"><div id="inspMvOut" style="width:${motion.value() * 100}%"></div></div></div></div>`;
    }
    const L = this.seq.length / 1000, startMax = Math.max(L, (c.start + c.dur) / 1000), durMax = Math.max(10, L);
    const fields = tpl ? [["_dur", "Length (s)", 0.1, Math.max(60, c.dur / 1000), 0.05], ...T.fields]
      : [["_start", "Start (s)", 0, +startMax.toFixed(2), 0.05], ["_dur", "Length (s)", 0.1, +durMax.toFixed(2), 0.05], ...T.fields];
    const val = (k) => (k === "_start" ? +(c.start / 1000).toFixed(2) : k === "_dur" ? +(c.dur / 1000).toFixed(2) : c.p[k]);
    for (const [k, label, a, b, step] of fields) {
      if (SHOW_IF[`${c.type}.${k}`] && !SHOW_IF[`${c.type}.${k}`](c.p)) continue;
      const hint = HINTS[`${c.type}.${k}`];
      if (hint) h += `<div class="hintwrap">`;
      if (a === "bool") h += `<div class="frow"><label><input type="checkbox" data-k="${k}" ${c.p[k] ? "checked" : ""}> ${label}</label></div>`;
      else if (a === "select" && k === "shape") {
        const name = (v) => b.find((o) => o[0] === v)[1];
        h += `<div class="frow"><label>${label}</label><div class="pick"><button type="button" class="pick-btn"><span>${name(c.p.shape)}</span>${this.spark(c.p.shape)}<span class="caret">▾</span></button>
          <div class="pick-menu" hidden>${b.map(([v, n]) => `<button type="button" data-v="${v}" class="${v === c.p.shape ? "on" : ""}"><span>${v === c.p.shape ? "✓ " : ""}${n}</span>${this.spark(v)}</button>`).join("")}</div></div></div>`;
      }
      else if (a === "select") h += `<div class="frow"><label>${label}</label><select data-k="${k}">${b.map(([v, n]) => `<option value="${v}" ${c.p[k] === v ? "selected" : ""}>${n}</option>`).join("")}</select></div>`;
      else h += `<div class="frow"><label>${label}</label><input type="range" min="${a}" max="${b}" step="${step}" data-k="${k}" value="${val(k)}"><input type="number" min="${a}" step="${step}" data-k="${k}" value="${val(k)}"></div>`;
      if (hint) h += `<div class="hint">${hint}</div></div>`;
    }
    if (c.p.points) h += `<p class="small">${c.p.points.length} points, ${((c.p.points.at(-1)?.[0] || 0) / 1000).toFixed(1)} s. <button data-act="fit">Fit length to curve</button></p>`;
    h += tpl ? `<p class="small">${T.help}</p><p class="small">Changes here apply to clips you add from now on, not to ones already on the timeline.</p>
        <div class="row"><button data-act="add" class="primary">Add to timeline</button><button data-act="reset">Reset to defaults</button></div>`
      : `<p class="small">${T.help}</p><div class="row"><button data-act="dup">Duplicate</button><button data-act="del" class="danger">Delete</button></div>`;
    box.innerHTML = h;

    let before = null;
    const set = (k, v, src) => {
      if (before === null) before = tpl ? "tpl" : this.snapshot();
      if (tpl && k === "_dur") c.dur = Math.max(100, Math.round(v * 1000));
      else if (k === "_start") { c.start = Math.max(0, Math.round(v * 1000)); this.place(c); }
      else if (k === "_dur") { c.dur = Math.max(100, Math.round(v * 1000)); const nx = this.laneClips(c.lane, c.id).find((o) => o.start >= c.start); if (nx) c.dur = Math.min(c.dur, nx.start - c.start); }
      else if (k === "fresh" && !v) delete c.p.fresh;   // off is the absence of it, so ticking and unticking leaves no change behind
      else c.p[k] = v;
      // Keep each slider and its number box in step (place() may have moved the clip).
      for (const kk of k.startsWith("_") ? ["_start", "_dur"] : [k]) {
        const shown = kk === "_start" ? +(c.start / 1000).toFixed(2) : kk === "_dur" ? +(c.dur / 1000).toFixed(2) : c.p[kk];
        box.querySelectorAll(`[data-k="${kk}"]`).forEach((o) => { if (o !== src && o.type !== "checkbox") o.value = shown; });
      }
      const el = !tpl && $("tlInner").querySelector(`.clip[data-id="${c.id}"]`);
      if (tpl && c.lane === "vibe") { const chip = document.querySelector(`.chip[data-i="${this.tpl.i}"] svg`); if (chip) chip.outerHTML = this.clipSpark(c); }
      if (el) { el.style.left = this.px(c.start) + "px"; el.style.width = Math.max(6, this.px(c.dur)) + "px"; el.querySelector("svg").innerHTML = this.path(c); el.querySelector(".cl").textContent = this.label(c); }
      $("inspWave").innerHTML = this.preview(c);
    };
    const done = () => {
      if (before === null) return;
      if (tpl) { before = null; this.saveTpl(); this.renderInspector(); return; }
      this.fitLength(); this.commit(before); before = null; this.render();
    };
    box.querySelectorAll("[data-k]").forEach((inp) => {
      inp.oninput = () => set(inp.dataset.k, inp.type === "checkbox" ? inp.checked : inp.tagName === "SELECT" ? inp.value : +inp.value, inp);
      inp.onchange = done;
    });
    const pick = box.querySelector(".pick");
    if (pick) {
      const menu = pick.querySelector(".pick-menu");
      const close = (e) => { if (!pick.contains(e.target)) { menu.hidden = true; document.removeEventListener("pointerdown", close, true); } };
      pick.querySelector(".pick-btn").onclick = () => {
        menu.hidden = !menu.hidden;
        if (!menu.hidden) document.addEventListener("pointerdown", close, true);
      };
      menu.querySelectorAll("button").forEach((o) => {
        o.onmouseenter = () => { $("inspWave").innerHTML = this.preview({ ...c, p: { ...c.p, shape: o.dataset.v } }); };   // preview on hover
        o.onclick = () => { document.removeEventListener("pointerdown", close, true); set("shape", o.dataset.v); done(); };
      });
      menu.onmouseleave = () => { $("inspWave").innerHTML = this.preview(c); };
    }
    if ($("inspMv")) { motion.bindRoi($("inspMv")); if (!motion.running) motion.drawIdle($("inspMv")); }
    box.querySelectorAll("[data-act]").forEach((b) => b.onclick = async () => {
      if (b.dataset.act === "pickwin") { await motion.pick("window"); if ($("inspMvSrc")) $("inspMvSrc").textContent = (motion.running ? "Tracking " + motion.srcLabel : "Not tracking anything.") + " Drag on the picture to set the detection box."; }
      else if (b.dataset.act === "mvtab") document.querySelector(`nav button[data-tab="motion"]`).click();
      else if (b.dataset.act === "add") this.add(c.lane, c.type, this.laneEnd(c.lane), c.dur, structuredClone(c.p));
      else if (b.dataset.act === "reset") { this.saveTpl(true); this.showTpl(this.tpl.i); }
      else if (b.dataset.act === "del") this.del(c.id);
      else if (b.dataset.act === "dup") this.dup(c.id);
      else if (b.dataset.act === "fit") this.mutate(() => { c.dur = Math.max(100, c.p.points.at(-1)[0]); this.place(c); });
    });
  },

  // ---- toolbar and keys
  bind() {
    document.querySelectorAll("#tlInner .lane").forEach((el) => this.bindLane(el));
    $("tlPlay").onclick = () => (this.playing ? this.pause() : this.play());
    $("tlStop").onclick = () => this.stop();
    $("tlLoop").checked = this.seq.loop !== false;
    $("tlLoop").onchange = () => this.mutate(() => { this.seq.loop = $("tlLoop").checked; });
    $("tlZoom").oninput = () => { this.zoom = +$("tlZoom").value; localStorage.setItem("kiiroo.zoom", this.zoom); this.render(); };
    $("tlPreset").onchange = () => { const i = $("tlPreset").value; if (i !== "") { this.stop(); this.load({ ...PRESETS[+i].make(), preset: PRESETS[+i].name }); log("timeline", "preset: " + PRESETS[+i].name); } };
    $("tlRecent").onfocus = $("tlRecent").onpointerdown = () => this.fillRecent();
    $("tlRecent").onchange = () => {
      const i = $("tlRecent").value; $("tlRecent").value = "";
      if (i === "") return;
      const list = JSON.parse(localStorage.getItem("kiiroo.timeline.autosaves") || "[]");
      this.stop(); this.load(JSON.parse(list[+i].seq)); log("timeline", "restored an autosave from " + new Date(list[+i].at).toLocaleTimeString());
    };
    $("tlUndo").onclick = () => this.undo(); $("tlRedo").onclick = () => this.redo();
    $("tlClear").onclick = () => { this.stop(); this.load({ v: 1, length: 30000, loop: true, clips: [] }); };
    $("tlSave").onclick = () => download(`kiiroo-timeline-${stamp()}.json`, JSON.stringify(this.seq, null, 1), "application/json");
    $("tlOpen").onclick = () => $("tlFile").click();
    $("tlFile").onchange = async () => {
      const f = $("tlFile").files[0]; if (!f) return;
      try { const j = JSON.parse(await f.text()); if (!Array.isArray(j.clips)) throw new Error("not a timeline file"); this.stop(); this.load(j); log("timeline", "opened " + f.name); }
      catch (e) { log("error", "open timeline: " + e.message); }
      $("tlFile").value = "";
    };
    let fsLane = "suction";   // which lane the next imported funscript goes on
    $("tlFsS").onclick = () => { fsLane = "suction"; $("tlFsFile").click(); };
    $("tlFsV").onclick = () => { fsLane = "vibe"; $("tlFsFile").click(); };
    $("tlFsFile").onchange = async () => {
      const f = $("tlFsFile").files[0]; if (!f) return;
      try {
        const acts = (JSON.parse(await f.text()).actions || []).slice().sort((a, b) => a.at - b.at);
        if (acts.length < 2) throw new Error("no actions");
        const lane = fsLane, pts = acts.map((a) => [a.at - acts[0].at, clamp(a.pos / 100, 0, 1)]);
        const c = this.add(lane, lane === "suction" ? "scurve" : "vcurve", this.pos, Math.max(500, pts.at(-1)[0]), { points: pts, invert: lane === "suction" });
        log("timeline", `funscript ${f.name}: ${acts.length} actions → ${lane} at ${(c.start / 1000).toFixed(1)} s`);
        document.querySelector(`nav button[data-tab="tl"]`).click();
      } catch (e) { log("error", "funscript: " + e.message); }
      $("tlFsFile").value = "";
    };
    const seekAt = (e) => this.seek(((e.clientX - $("tlInner").getBoundingClientRect().left) / this.zoom) * 1000);
    $("tlRuler").onpointerdown = (e) => {
      seekAt(e); $("tlRuler").setPointerCapture(e.pointerId);
      $("tlRuler").onpointermove = seekAt; $("tlRuler").onpointerup = () => { $("tlRuler").onpointermove = null; };
    };
    window.addEventListener("resize", () => this.render());
    for (const id of ["suckLimit", "autoRel", "autoRelS", "backend"]) $(id).addEventListener("change", () => this.warn());
    for (const id of ["tlSnap", "tlPreset", "tlRecent"]) $(id).addEventListener("change", () => $(id).blur());   // so Space plays again
    document.addEventListener("keydown", (e) => {
      if (!$("tl").classList.contains("on") || (/^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName) && e.target.type !== "range")) return;
      if (e.target.type === "range" && e.key.startsWith("Arrow")) return;   // arrows move the slider; Space and the rest still work
      const mod = e.metaKey || e.ctrlKey;
      if (e.key === " ") { e.preventDefault(); $("tlPlay").click(); }
      else if ((e.key === "Delete" || e.key === "Backspace") && this.sel) { e.preventDefault(); this.del(this.sel); }
      else if (mod && e.key.toLowerCase() === "d" && this.sel) { e.preventDefault(); this.dup(this.sel); }
      else if (mod && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? this.redo() : this.undo(); }
      else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && this.sel) {
        e.preventDefault();
        const c = this.find(this.sel), step = (+$("tlSnap").value || 100) * (e.key === "ArrowLeft" ? -1 : 1);
        const others = this.laneClips(c.lane, c.id), prev = others.filter((o) => o.start < c.start).pop(), next = others.find((o) => o.start >= c.start);
        this.mutate(() => { c.start = clamp(c.start + step, prev ? prev.start + prev.dur : 0, (next ? next.start : Infinity) - c.dur); });
      }
    });
  },
};

// ---- presets (seconds → ms helper keeps them readable)
const S = (s) => Math.round(s * 1000);
// Lays clips end to end on each lane, times in seconds: build().suck(1.5, 50).release(1).vib(2.5, {...}).done()
function build() {
  const clips = [], at = { suction: 0, vibe: 0 };
  const put = (lane, type, dur, p) => { if (dur > 0.001) { clips.push(timeline.mk(lane, type, S(at[lane]), S(at[lane] + dur) - S(at[lane]), p)); at[lane] += dur; } return b; };
  const b = {
    suck: (d, from, to = from) => put("suction", "suck", d, { from, to }), hold: (d) => put("suction", "hold", d), release: (d) => put("suction", "release", d),
    stage: (d, steps, vent) => put("suction", "stage", d, { steps, vent }), rest: (d) => put("suction", "rest", d),
    vib: (d, p) => put("vibe", "vibe", d, p), vrest: (d) => put("vibe", "rest", d),
    done: () => ({ v: 1, length: S(Math.max(at.suction, at.vibe)), loop: true, clips }),
  };
  return b;
}
const PRESETS = [
  { name: "Build and release", make() {
    const m = (...a) => timeline.mk(...a);
    // Suck plus hold stays under the default 5 s auto-release.
    return { v: 1, length: S(7), loop: true, clips: [
      m("suction", "suck", 0, S(2.5), { from: 40, to: 70 }), m("suction", "hold", S(2.5), S(2)), m("suction", "release", S(4.5), S(2.5)),
      m("vibe", "vibe", 0, S(4.5), { shape: "ramp", lo: 20, hi: 85 }), m("vibe", "vibe", S(4.5), S(2.5), { shape: "pulse", lo: 0, hi: 70, rate: 3 }),
    ] };
  } },
  { name: "Edge staircase (set the time limit to 12 s)", make() {
    const m = (...a) => timeline.mk(...a), c = [];
    let t = 0;
    for (const lv of [45, 60, 75]) { c.push(m("suction", "suck", S(t), S(1.5), { from: lv, to: lv })); c.push(m("suction", "hold", S(t + 1.5), S(1.5))); t += 3; }
    c.push(m("suction", "stage", S(t), S(3), { steps: 3, vent: 100 })); c.push(m("suction", "release", S(t + 3), S(2)));
    c.push(m("vibe", "vibe", 0, S(t + 3), { shape: "wave", lo: 25, hi: 80, rate: 0.5, motors: "offset", phase: 90 }));
    return { v: 1, length: S(t + 5), loop: true, clips: c };
  } },
  { name: "Pulse tease", make() {
    const m = (...a) => timeline.mk(...a), c = [];
    for (let i = 0; i < 4; i++) { c.push(m("suction", "suck", S(i * 2), S(1), { from: 55, to: 55 })); c.push(m("suction", "release", S(i * 2 + 1), S(1))); }
    c.push(m("vibe", "vibe", 0, S(8), { shape: "pulse", lo: 0, hi: 80, rate: 1, duty: 50, motors: "offset", phase: 180 }));
    return { v: 1, length: S(8), loop: true, clips: c };
  } },
  // Presets keep suction under the default 5 s auto-release unless the name says otherwise.
  { name: "Heartbeat", make() {
    const m = (...a) => timeline.mk(...a);
    return { v: 1, length: S(6), loop: true, clips: [
      m("suction", "suck", 0, S(1), { from: 50, to: 50 }), m("suction", "hold", S(1), S(2.5)), m("suction", "release", S(3.5), S(1.5)), m("suction", "rest", S(5), S(1)),
      m("vibe", "vibe", 0, S(6), { shape: "heartbeat", lo: 0, hi: 90, rate: 1.1 }),
    ] };
  } },
  { name: "Wave rider", make() {
    const m = (...a) => timeline.mk(...a);
    return { v: 1, length: S(8), loop: true, clips: [
      m("suction", "suck", 0, S(2), { from: 35, to: 60 }), m("suction", "hold", S(2), S(2)), m("suction", "release", S(4), S(2)), m("suction", "rest", S(6), S(2)),
      m("vibe", "vibe", 0, S(8), { shape: "wave", lo: 10, hi: 90, rate: 0.25, motors: "offset", phase: 90 }),
    ] };
  } },
  { name: "Slow build, staged let-down", make() {
    const m = (...a) => timeline.mk(...a);
    return { v: 1, length: S(8), loop: true, clips: [
      m("suction", "suck", 0, S(3), { from: 30, to: 75 }), m("suction", "stage", S(3), S(1.5), { steps: 3, vent: 100 }), m("suction", "release", S(4.5), S(1.5)), m("suction", "rest", S(6), S(2)),
      m("vibe", "vibe", 0, S(3), { shape: "ramp", lo: 10, hi: 90 }), m("vibe", "vibe", S(3), S(3), { shape: "wave", lo: 30, hi: 80, rate: 1 }), m("vibe", "rest", S(6), S(2)),
    ] };
  } },
  { name: "Quick flutter", make() {
    const m = (...a) => timeline.mk(...a), c = [];
    for (let i = 0; i < 5; i++) { c.push(m("suction", "suck", S(i * 1.2), S(0.6), { from: 60, to: 60 })); c.push(m("suction", "release", S(i * 1.2 + 0.6), S(0.6))); }
    c.push(m("vibe", "vibe", 0, S(6), { shape: "random", lo: 30, hi: 90, rate: 3 }));
    return { v: 1, length: S(6), loop: true, clips: c };
  } },
  { name: "Alternating motors", make() {
    const m = (...a) => timeline.mk(...a), c = [];
    for (let i = 0; i < 2; i++) { const t = i * 4; c.push(m("suction", "suck", S(t), S(1.5), { from: 50, to: 50 }), m("suction", "hold", S(t + 1.5), S(1.5)), m("suction", "release", S(t + 3), S(1))); }
    c.push(m("vibe", "vibe", 0, S(8), { shape: "pulse", lo: 0, hi: 85, rate: 0.7, duty: 50, motors: "offset", phase: 180 }));
    return { v: 1, length: S(8), loop: true, clips: c };
  } },
  { name: "Vibration ladder (no suction)", make() {
    const m = (...a) => timeline.mk(...a), c = [];
    [20, 40, 60, 80, 100].forEach((lv, i) => c.push(m("vibe", "vibe", S(i * 1.5), S(1.5), { shape: "steady", hi: lv })));
    c.push(m("vibe", "rest", S(7.5), S(1.5)));
    return { v: 1, length: S(9), loop: true, clips: c };
  } },
  { name: "Long tease (set the time limit to 15 s)", make() {
    const m = (...a) => timeline.mk(...a);
    return { v: 1, length: S(16), loop: true, clips: [
      m("suction", "suck", 0, S(2), { from: 40, to: 40 }), m("suction", "hold", S(2), S(3)), m("suction", "suck", S(5), S(1.5), { from: 55, to: 65 }),
      m("suction", "hold", S(6.5), S(3)), m("suction", "stage", S(9.5), S(2), { steps: 2, vent: 150 }), m("suction", "suck", S(11.5), S(1), { from: 70, to: 70 }),
      m("suction", "release", S(12.5), S(2)), m("suction", "rest", S(14.5), S(1.5)),
      m("vibe", "vibe", 0, S(5), { shape: "wave", lo: 0, hi: 40, rate: 0.3 }), m("vibe", "vibe", S(5), S(4.5), { shape: "heartbeat", lo: 10, hi: 70, rate: 1 }),
      m("vibe", "vibe", S(9.5), S(3), { shape: "ramp", lo: 40, hi: 100 }), m("vibe", "rest", S(12.5), S(3.5)),
    ] };
  } },
  { name: "Motion sync (needs the Motion tab)", make() {
    const m = (...a) => timeline.mk(...a);
    return { v: 1, length: S(60), loop: true, clips: [m("suction", "smotion", 0, S(60)), m("vibe", "vmotion", 0, S(60))] };
  } },
  // ---- ideas found online (sources in the README). Every one keeps suction under the 5 s auto-release.
  { name: "Sets of nine (1 min 48 s)", about: "The Taoist \"sets of nine\": nine shallow strokes and one deep, then eight and two, and so on to one and nine. Shallow is a short, light suck; deep is longer and stronger.", make() {
    const b = build();
    for (let deep = 1; deep <= 9; deep++) {
      const n = 10 - deep;
      b.vib(n * 0.8, { shape: "pulse", lo: 0, hi: 25, rate: 1.25, duty: 50 }); for (let i = 0; i < n; i++) b.suck(0.4, 40).release(0.4);
      b.vib(deep * 1.6, { shape: "pulse", lo: 10, hi: 45 + deep * 4, rate: 0.625, duty: 60 }); for (let i = 0; i < deep; i++) b.suck(1, 70).release(0.6);
    }
    return b.done();
  } },
  { name: "Stop-start edging", about: "Everything runs, then everything stops: 8 s on and 3 s off, twice, then 20 s on and 5 s off. Those are the timings reviewers give for the Autoblow AI's two edging modes.", make() {
    const b = build();
    for (const [on, off, hi] of [[8, 3, 65], [8, 3, 75], [20, 5, 85]]) {
      b.vib(on, { shape: "wave", lo: 30, hi, rate: 0.5 }).vrest(off);
      for (let i = 0; i < on / 2; i++) b.suck(1.2, 45 + (hi - 65)).release(0.8);
      b.rest(off);
    }
    return b.done();
  } },
  { name: "Three false finishes", about: "Three slow builds, each going higher than the last, and each cut dead at the top. Based on the \"slow build, instant drop\" patterns people share for app-controlled toys.", make() {
    const b = build();
    for (const [len, top, off] of [[12, 60, 3], [12, 80, 4], [16, 100, 6]]) {
      b.vib(len, { shape: "ramp", lo: 15, hi: top }).vrest(off);
      for (let i = 0; i < len / 4; i++) { const lv = Math.round(35 + (top - 25) * 0.52 * (i + 1) / (len / 4)); b.suck(1.5, lv, lv + 5).hold(1.5).release(1); }
      b.rest(off);
    }
    return b.done();
  } },
  { name: "Flutter, then gulp", about: "Six quick sips and one long pull, a rhythm built into some automatic penis pumps (0.5 s suck and 0.25 s release, six times, then a 2 s suck).", make() {
    const b = build();
    b.vib(4.5, { shape: "pulse", lo: 0, hi: 35, rate: 1 / 0.75, duty: 65 }).vib(2, { shape: "ramp", lo: 40, hi: 90 }).vrest(1.5);
    for (let i = 0; i < 6; i++) b.suck(0.5, 50).release(0.25);
    b.suck(2, 60, 75).release(1.5);
    return b.done();
  } },
  { name: "Travelling buzz", about: "Uses a touch illusion: two buzzes about a quarter of a second apart can feel like one buzz moving between the motors. It goes one way, then back. The timing comes from skin research, not from this toy, so try Motor 2 offset between 45 and 105 degrees.", make() {
    const b = build(), v = { shape: "pulse", lo: 0, hi: 65, rate: 0.8, duty: 50, motors: "offset" };   // 625 ms on; best gap 0.32 x 625 + 47 = 247 ms, about 75 degrees
    b.vib(5, { ...v, phase: 75 }).vib(5, { ...v, phase: 285 });
    b.suck(1.5, 45).hold(2).release(1.5).suck(1.5, 55).hold(2).release(1.5);
    return b.done();
  } },
  { name: "Slow breath", about: "Six breaths a minute: breathe in while the suction builds, out while it lets go in steps. The vibration drifts slowly from one motor to the other and back.", make() {
    const b = build();
    b.vib(10, { shape: "wave", lo: 5, hi: 45, rate: 0.1, motors: "offset", phase: 180 });
    b.suck(2.5, 30, 55).hold(1).stage(1, 2, 100).release(1.5).rest(4);
    return b.done();
  } },
  { name: "Three against four", about: "Three sucks for every four buzzes, so the two only land together once every 6 s. Harder to tune out than a single beat.", make() {
    const b = build();
    b.vib(6, { shape: "pulse", lo: 5, hi: 75, rate: 1 / 1.5, duty: 45 });
    for (let i = 0; i < 3; i++) b.suck(1.1, i ? 50 : 65).release(0.9);
    return b.done();
  } },
  { name: "Plateau and spikes", about: "A steady 60% for 20 s, then a 3 s jump to full with a strong suck, and back down. Another popular home-made pattern.", make() {
    const b = build();
    b.vib(20, { shape: "steady", hi: 60 }).vib(3, { shape: "steady", hi: 100 }).vib(2, { shape: "rampdown", lo: 10, hi: 60 });
    for (let i = 0; i < 5; i++) b.suck(1.5, 40).hold(1).release(1.5);
    b.suck(3, 65, 80).release(2);
    return b.done();
  } },
  { name: "Wild card", wild: true, about: "Off, tease, medium and high in an uneven order, with pauses you won't see coming. Based on a home-made randomiser.", make(rnd) {
    const b = build(), T = 15, M = 45, H = 80;
    // [length s, level, shape, sucks]; level 0 is a pause
    let list = [[8, T, "random", 2], [2, 0, "", 0], [6, M, "pulse", 3], [4, H, "steady", 1], [3, 0, "", 0], [10, T, "wave", 2], [1.5, H, "steady", 0],
      [2.5, 0, "", 0], [7, M, "random", 3], [5, H, "heartbeat", 2], [6, 0, "", 0]];
    if (rnd) {   // the same ingredients, shuffled, each 60-140% as long; no two pauses together
      do { for (let i = list.length - 1; i > 0; i--) { const k = Math.floor(rnd() * (i + 1)); [list[i], list[k]] = [list[k], list[i]]; } }
      while (list.some((x, i) => i && !x[1] && !list[i - 1][1]));
      // A suck, its release and a gap need about 2 s, so a shortened block gets fewer.
      list = list.map(([len, lv, shape, sucks]) => { const l = Math.round(len * (0.6 + 0.8 * rnd()) * 10) / 10; return [l, lv, shape, Math.min(sucks, Math.floor(l / 2))]; });
    }
    for (const [len, lv, shape, sucks] of list) {
      if (lv) b.vib(len, { shape, lo: shape === "steady" ? 0 : Math.round(lv / 3), hi: lv, rate: shape === "wave" ? 0.3 : 2, ...(rnd && shape === "random" ? { fresh: true } : {}) }); else b.vrest(len);
      const each = sucks ? len / sucks : 0;
      for (let i = 0; i < sucks; i++) b.suck(Math.min(2, each * 0.4), Math.round(35 + lv * 0.45)).release(1).rest(each - Math.min(2, each * 0.4) - 1);
      if (!sucks) b.rest(len);
    }
    return b.done();
  } },
];

