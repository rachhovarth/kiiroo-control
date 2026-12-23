"use strict";
// PowerBlow buttons (Direct output). The device sends a notification on 0x1500 when a button is pressed or
// let go. The four messages are built in (BTN_DEFAULTS.map); "Learn again" is there for a firmware that sends
// something else. Settings and any relearned mapping are kept in localStorage.
// Default actions: holding up pumps at 50% with the LED red; letting go holds (pump off, LED back to blue);
// down vents a 50 ms puff, then another every 0.4 s until it is let go (LED green meanwhile). Each puff
// lets out a share of what is left, so holding down lowers the suction step by step.
// While connected over Bluetooth the firmware does nothing with its own buttons (checked on a real device:
// with "Buttons control the PowerBlow" unticked, presses had no effect). So this mapping is all
// they do. The power button is the exception: a press always stops everything and releases (see handle()).

const BTN_DEFAULTS = { enabled: true, upLevel: 50, upColor: "#ff0000", downMs: 50, downEvery: 400, downColor: "#00ff00", flashMs: 400,
  // Captured from a real PowerBlow R1 (firmware 30.0), so nothing needs learning.
  // [button that changed: 1 up, 2 down, 3 power] [up pressed] [down pressed] [power pressed]
  map: { "01 ff 00 00": "up_down", "01 00 00 00": "up_up", "02 00 ff 00": "down_down", "02 00 00 00": "down_up",
    "03 00 00 ff": "power_down", "03 00 00 00": "power_up" } };

const buttons = {
  cfg: (() => { try { const c = { ...BTN_DEFAULTS, ...JSON.parse(localStorage.getItem("kiiroo.buttons.v1") || "{}") }; c.map = { ...BTN_DEFAULTS.map, ...c.map };
    for (const k in c.map) if (c.map[k] === "ignore") c.map[k] = "down_up"; return c; } catch (_) { return { ...BTN_DEFAULTS }; } })(),
  learning: null, upTimer: null, upUntil: 0, flashN: 0, downTimer: null, downAt: 0,
  // Delays use the Worker-backed sleep(): main-thread timers are slowed down in a hidden tab.
  after(ms, fn) { const n = ++this.flashN; sleep(ms).then(() => { if (n === this.flashN) fn(); }); },

  save() { localStorage.setItem("kiiroo.buttons.v1", JSON.stringify(this.cfg)); },
  learned() { return Object.values(this.cfg.map).includes("up_down") && Object.values(this.cfg.map).includes("down_down"); },
  // Down's let-go. Mappings learned before holding down did anything stored it as "ignore".
  isDownUp(a) { return a === "down_up" || a === "ignore"; },
  hasDownRelease() { return Object.values(this.cfg.map).some((a) => this.isDownUp(a)); },
  usingKnown() { return JSON.stringify(Object.entries(this.cfg.map).sort()) === JSON.stringify(Object.entries(BTN_DEFAULTS.map).sort()); },
  hasUpRelease() { return Object.values(this.cfg.map).includes("up_up"); },
  rgb(hex) { return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)); },
  led(hex, note) { if (lab.kinds.has("powerblow")) direct.write("powerblow", "1601", [...this.rgb(hex), 0], note); },
  ledOff(note) { if (lab.kinds.has("powerblow")) direct.write("powerblow", "1601", IDLE_LED, note); },
  status(text) { const el = $("btnStatus"); if (el) el.textContent = text; },

  // ---- events from the device
  handle(hex) {
    const last = $("dBtnLast"); if (last) last.textContent = `last message: ${hex} at ${new Date().toLocaleTimeString()}`;
    // Power is the emergency release on the device itself: it always works, even with the mapping switched off
    // or while learning. The firmware switches off only after a hold of about 8 s, so a press also vents
    // before a power-off (switching off by itself keeps the vacuum in).
    if (BTN_DEFAULTS.map[hex] === "power_down") { this.learning = null; stopAll("PowerBlow power button"); this.status("Power button: everything stopped, full release sent."); return; }
    if (BTN_DEFAULTS.map[hex] === "power_up") return;
    if (this.learning) { this.learn(hex); return; }
    if (!this.cfg.enabled || drive.backend !== "direct") return;
    const a = this.cfg.map[hex];
    if (!a) { if (!this.learned()) this.status(`Button message ${hex} isn't mapped yet: use Learn again.`); return; }
    if (a === "up_down") this.upPress();
    else if (a === "up_up") this.upRelease();
    else if (a === "down_down") this.downPress();
    else if (this.isDownUp(a)) this.downRelease();
  },
  upPress() {
    // Without a learned "let go" message, keep pumping only while press messages keep arriving
    // (1.5 s after the last one), so a missed release can't leave the pump running.
    this.upUntil = performance.now() + 1500;
    if (this.upTimer) return;
    this.downRelease(); direct.stopHold();   // the button takes over from a pump run on the page
    const lvl = () => this.cfg.upLevel / 100;
    this.led(this.cfg.upColor, "up button: LED");
    drive.pump(lvl(), 700, `up button: pump ${this.cfg.upLevel}%`, true);
    this.upTimer = every(450, () => {
      // Link lost: the let-go message can't arrive, so don't carry on pumping after a reconnect.
      if (!lab.kinds.has("powerblow")) { this.stop(); return; }
      if (!this.hasUpRelease() && performance.now() > this.upUntil) { this.upRelease(); return; }
      drive.pump(lvl(), 700, "", true);
    });
  },
  upRelease() {
    if (!this.upTimer) return;
    cancelEvery(this.upTimer); this.upTimer = null;
    drive.hold("up button let go");
    this.ledOff("up button let go: LED back to blue");
  },
  downPress() {
    this.upRelease(); direct.stopHold();
    if (this.downTimer) return;
    let n = 0;
    const puff = () => performance.now() < drive.fullVentUntil ? null : drive.release(`down button: puff ${++n}, ${this.cfg.downMs} ms`, this.cfg.downMs, 255, true);
    puff();
    this.flashN++;                                       // cancel an earlier press's pending LED off
    this.led(this.cfg.downColor, "down button: LED on");
    this.downAt = performance.now();
    // Without a learned let-go message there's no way to know when to stop: one puff per press.
    if (!this.hasDownRelease()) { this.after(this.cfg.flashMs, () => this.ledOff("down button: LED back to blue")); return; }
    // The gap between puffs is never shorter than the puff itself, so the valve always shuts in between.
    this.downTimer = every(Math.max(this.cfg.downEvery, this.cfg.downMs + 100), () => {
      if (!lab.kinds.has("powerblow")) { this.stop(); return; }
      puff();
    });
  },
  downRelease() {
    if (!this.downTimer) return;
    cancelEvery(this.downTimer); this.downTimer = null;
    // A quick tap still shows the colour for flashMs.
    this.after(Math.max(0, this.cfg.flashMs - (performance.now() - this.downAt)), () => { if (!this.upTimer) this.ledOff("down button: LED back to blue"); });
  },
  stop() {
    if (this.upTimer) { cancelEvery(this.upTimer); this.upTimer = null; }
    if (this.downTimer) { cancelEvery(this.downTimer); this.downTimer = null; }
  },

  // ---- learning: hold up, let go, press down
  startLearn() {
    if (!lab.kinds.has("powerblow")) { this.status("Connect the PowerBlow first (Direct output)."); return; }
    this.stop();
    this.cfg.map = {};      // saved only when learning finishes, so giving up halfway keeps the old mapping
    this.learning = { step: "up_down" };
    this.status("Learning 1/3: press and HOLD the up button…");
  },
  learn(hex) {
    const L = this.learning, map = this.cfg.map, next = (step, text, wait) => {
      L.step = step; this.status(text); L.n = (L.n || 0) + 1;
      if (wait) { const n = L.n; sleep(3000).then(() => { if (this.learning === L && L.n === n) wait(); }); }
    };
    if (L.step === "up_down") {
      map[hex] = "up_down"; L.up = hex;
      // If letting go sends nothing within 3 s, carry on without a release message.
      next("up_up", "Learning 2/3: now let go of the up button…", () => next("down_down", "Learning 3/3: no let-go message seen (fine). Press the down button once…"));
    } else if (L.step === "up_up") {
      if (hex === L.up) return;                          // repeats while held
      map[hex] = "up_up";
      next("down_down", "Learning 3/3: press the down button once…");
    } else if (L.step === "down_down") {
      if (map[hex]) { this.status(`That message (${hex}) came from the up button. Press the DOWN button…`); return; }
      map[hex] = "down_down"; L.down = hex;
      next("down_up", "Learning: finishing…", () => this.finishLearn());
    } else if (L.step === "down_up") {
      if (hex !== L.down && !map[hex]) map[hex] = "down_up";
      this.finishLearn();
    }
  },
  finishLearn() {
    this.learning = null; this.save();
    this.status(this.summary());
    log("button", "learned: " + JSON.stringify(this.cfg.map));
  },
  summary() {
    const m = this.cfg.map, of = (a) => Object.keys(m).filter((k) => m[k] === a).join(", ") || "–";
    if (this.usingKnown()) return "Up, down and power are built in: nothing to learn.";
    return this.learned() ? `Learned. Up: ${of("up_down")} (let go: ${of("up_up")}), down: ${of("down_down")} (let go: ${[of("down_up"), of("ignore")].filter((x) => x !== "–").join(", ") || "–"}).` : "Not learned yet: press Learn again, then follow the prompts.";
  },

  // ---- the panel inside the Direct PowerBlow card
  html(tip, ctl) {
    const c = this.cfg;
    // Folded: these are settings, not controls. Kept open across redraws once opened.
    return `<details id="bFold" ${this.open ? "open" : ""}><summary><b>Buttons on the PowerBlow</b> ${tip("While connected, the PowerBlow does nothing with its own buttons: this page decides what they do, and with the box unticked up and down are dead. The power button is separate: a short press always stops everything and releases fully. Direct output only.")}</summary>
      <div class="row"><label><input id="bEnabled" type="checkbox" ${c.enabled ? "checked" : ""}> Up and down control the PowerBlow</label></div>
      ${ctl("Up: pump at", "Pumps while held. Letting go stops the pump and keeps the vacuum.", "bUpLvl", 1, 100, 1, c.upLevel, "%")}
      ${ctl("Down: puff", "A tap lets out one puff. Holding it keeps puffing until you let go, so the suction drops in steps.", "bDownMs", 50, 1000, 50, c.downMs, "ms")}
      ${ctl("then every", "", "bDownEv", 200, 2000, 50, c.downEvery, "s", 'data-div="1000"')}
      <div class="row"><label>LED while held: up</label><input id="bUpCol" type="color" value="${c.upColor}"><label>down</label><input id="bDownCol" type="color" value="${c.downColor}"></div>
      <div class="row"><button id="bLearn" title="Only needed if a different firmware sends other messages">Learn again</button><span class="small" id="btnStatus">${this.summary()}</span></div>
      <div class="small" id="dBtnLast"></div></details>`;
  },
  bind() {
    $("bFold").ontoggle = () => { this.open = $("bFold").open; };
    const c = this.cfg, set = (k, v) => { c[k] = v; this.save(); };
    $("bEnabled").onchange = () => set("enabled", $("bEnabled").checked);
    $("bLearn").onclick = () => this.startLearn();
    $("bUpLvl").oninput = () => { set("upLevel", +$("bUpLvl").value); };
    $("bDownMs").oninput = () => { set("downMs", +$("bDownMs").value); };
    $("bDownEv").oninput = () => { set("downEvery", +$("bDownEv").value); };
    $("bUpCol").oninput = () => set("upColor", $("bUpCol").value);
    $("bDownCol").oninput = () => set("downColor", $("bDownCol").value);
  },
};
