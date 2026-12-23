"use strict";
// Live update. bridge.py watches index.html and js/*.js and sends "update" when they change. The page
// reloads itself only when nothing is running (otherwise it waits, with a banner), and puts things back:
// tab, selected clip, scroll, undo history and settings. In Direct mode it tells the bridge first
// ("detach"), so the bridge keeps the devices connected for a few seconds instead of releasing them,
// and the reloaded page takes them back ("attach" with this tab's id).

// Settings kept for this browser tab (sessionStorage): a reload, automatic or ⌘R, keeps them; a new
// tab starts from the safe defaults. "Allow suction over 4 s" is left out on purpose.
const KEEP_IDS = ["limSuck", "limVibe", "suckLimit", "autoRel", "autoRelS", "coolS", "psScale", "psStart1", "psStart2", "tlSnap", "labResp",
  "mvMode", "mvTrack", "mvSens", "mvSmooth", "mvRange", "mvInvert", "mvIdle", "mvRel", "mvHold", "mvMin", "mvMax",
  "mvVlo", "mvVhi", "mvRecLane", "bpUrl"];

const live = {
  token: sessionStorage.getItem("kiiroo.tab") || (() => { const t = Math.random().toString(36).slice(2, 10); sessionStorage.setItem("kiiroo.tab", t); return t; })(),
  version: document.querySelector('meta[name="kiiroo-version"]')?.content || "",
  pending: "", waiter: null, reloading: false,

  // ---- settings
  saveUI() {
    const v = {};
    for (const id of KEEP_IDS) { const el = $(id); if (el) v[id] = el.type === "checkbox" ? el.checked : el.value; }
    sessionStorage.setItem("kiiroo.ui", JSON.stringify(v));
  },
  restoreUI() {
    let v = {}; try { v = JSON.parse(sessionStorage.getItem("kiiroo.ui") || "{}"); } catch (_) {}
    for (const [id, val] of Object.entries(v)) {
      const el = $(id); if (!el) continue;
      if (el.type === "checkbox") el.checked = val; else el.value = val;
      el.dispatchEvent(new Event("input"));    // refresh labels such as "80%"
    }
    for (const id of KEEP_IDS) { const el = $(id); if (el) { el.addEventListener("input", () => this.saveUI()); el.addEventListener("change", () => this.saveUI()); } }
  },

  // ---- when is it safe to reload?
  busy() {
    if (timeline.playing) return "the timeline is playing";
    if (motion.running) return "a window is shared for motion tracking (sharing can't survive a reload)";
    if ($("mvDriveS").checked || $("mvDriveV").checked) return "motion is driving the devices";
    if (lab.running || rate.resolve) return "a Test lab experiment is running";
    if (direct.holdTimer) return "the pump is being run by hand";
    if (buttons.upTimer || buttons.downTimer || buttons.learning) return "a PowerBlow button is held, or buttons are being learned";
    if (link.lost.size) return "a device lost its Bluetooth link and is being reconnected";
    if (safety.suckSince || drive.state.suck !== "released") return "the PowerBlow is holding suction";
    if (drive.state.a > 0 || drive.state.b > 0) return "the PowerShot is running";
    for (const d of bp.devs.values()) if (d.ui?.sliders?.some((s) => +s.value > 0)) return "a PowerShot slider is up";
    return "";
  },
  onUpdate(v) {
    if (!v || v === this.version || this.reloading) return;
    this.pending = v;
    const why = this.busy();
    if (!why) { this.reload(); return; }
    this.banner(why);
    if (!this.waiter) this.waiter = every(1000, () => { const w = this.busy(); if (!w) this.reload(); else this.banner(w); });
  },
  banner(why) {
    $("updMsg").textContent = `A new version of this page is ready and will load by itself when nothing is running. Waiting because ${why}.`;
    $("updbar").hidden = false;
  },

  // ---- reload and put things back
  reload(force = false) {
    if (this.reloading) return;
    if (force && this.busy()) stopAll("reload for update");
    this.reloading = true;
    if (this.waiter) cancelEvery(this.waiter);
    this.saveUI();
    const t = timeline;
    sessionStorage.setItem("kiiroo.reload", JSON.stringify({
      tab: document.querySelector("nav button.on")?.dataset.tab, sel: t.sel, tpl: t.tpl ? t.tpl.i : null,
      hist: t.hist.slice(-50), fut: t.fut.slice(-50), scrollY, tlScroll: $("tlScroll").scrollLeft, pos: t.pos,
    }));
    if (lab.ws && lab.ws.readyState === 1 && lab.kinds.size) lab.send({ op: "detach" });
    log("ui", "reloading for the new version");
    setTimeout(() => location.reload(), 150);    // let the detach message go out first
  },
  restoreState() {
    let r = null; try { r = JSON.parse(sessionStorage.getItem("kiiroo.reload") || "null"); } catch (_) {}
    sessionStorage.removeItem("kiiroo.reload");
    if (!r) return;
    const t = timeline;
    t.hist = r.hist || []; t.fut = r.fut || [];
    if (r.tab) document.querySelector(`nav button[data-tab="${r.tab}"]`)?.click();
    if (r.tpl !== null && r.tpl !== undefined && PALETTE[r.tpl]) t.showTpl(r.tpl);
    else if (r.sel && t.find(r.sel)) t.select(r.sel);
    if (r.pos) t.seek(r.pos);
    requestAnimationFrame(() => { $("tlScroll").scrollLeft = r.tlScroll || 0; scrollTo(0, r.scrollY || 0); });
    log("ui", "updated to the new version; state restored");
  },
};
$("updNow").onclick = () => live.reload(true);
