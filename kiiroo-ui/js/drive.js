"use strict";
// Output layer shared by the timeline, the Motion tab and the live mappers.
//
// Two backends:
//  - direct:   raw GATT writes through bridge.py. Full PowerBlow control: pump for an exact time,
//              hold (pump off, vacuum stays), partial release bursts, explicit valve close.
//  - intiface: the Buttplug engine built from PR #1020. The PowerBlow is one Constrict output:
//              a level above 0 pumps for up to 12.75 s, 0 is pump off plus a full release.
//              It cannot hold with the pump off or release part of the vacuum.
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const MOTOR_OFF = 0.005;   // below half a percent counts as off
const VENT_TAU_MS = 300;   // suction meter: level left after a vent = exp(-vent ms / this); a guess, see release()

class Chan {
  // Serialises the writes for one output and drops stale ones: a newer pump or vibration value
  // replaces a queued one, so a slow link (the simulator's 1 s write acks) never builds a backlog.
  // Releases, holds and vents are never collapsed.
  constructor(name, send) { this.name = name; this.send = send; this.q = []; this.busy = false; }
  push(cmd) {
    const last = this.q[this.q.length - 1];
    if (last && last.kind === cmd.kind && (cmd.kind === "pump" || cmd.kind === "vibe")) this.q[this.q.length - 1] = cmd;
    else this.q.push(cmd);
    this.run();
  }
  clear() { this.q = []; }
  async run() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.q.length) {
        const c = this.q.shift();
        try { await this.send(c); } catch (e) { log("error", `${this.name}: ${e.message}`); }
      }
    } finally { this.busy = false; }
  }
}

const drive = {
  backend: "direct",
  autoConnect: false,
  state: { suck: "released", level: 0, a: 0, b: 0 },
  warned: {},
  opening: new Set(),     // devices being searched for after Connect devices (Direct)
  valveMaybeOpen: true,   // direct mode: close the valve (1402 00 04) before the next pump after a release

  setBackend(b) {
    this.backend = b === "intiface" ? "intiface" : "direct";
    $("backend").value = this.backend;
    localStorage.setItem("kiiroo.backend", this.backend); sessionStorage.setItem("kiiroo.backend", this.backend);
    this.onDevices();
    if (typeof timeline !== "undefined" && timeline.seq) timeline.render();
    log("drive", "output: " + (this.backend === "direct" ? "Direct BLE (bridge.py)" : "Intiface / Buttplug"));
  },
  hasPB() { return this.backend === "direct" ? lab.kinds.has("powerblow") : !!bp.pb(); },
  hasPS() { return this.backend === "direct" ? lab.kinds.has("powershot") : !!bp.ps(); },
  onDevices() {
    const bat = (k) => (direct.battery[k] !== undefined ? ` · ${direct.battery[k]}%` : "");
    const dir = this.backend === "direct";
    const show = (el, name, k, on) => {
      const low = on && direct.battery[k] < 20;
      const [t, c] = on ? ["connected" + bat(k) + (low ? " low" : ""), low ? "warn" : "ok"] : dir && link.lost.has(k) ? ["reconnecting…", "bad"] : dir && this.opening.has(k) ? ["searching…", "warn"] : ["not connected", ""];
      pill($(el), `${name}: ${t}`, c);
    };
    show("pbPill", "PowerBlow", "powerblow", this.hasPB()); show("psPill", "PowerShot", "powershot", this.hasPS());
    $("bpState").hidden = dir;   // Intiface isn't used with Direct output
    // Redraw the Direct device cards only when what's connected changes, not mid-drag.
    const key = `${this.backend}:${lab.kinds.has("powerblow")}:${lab.kinds.has("powershot")}`;
    if (key !== this.cardsKey) { this.cardsKey = key; direct.render(); }
  },
  async connect() {
    if (this.backend === "direct") {
      log("drive", "connecting PowerBlow and PowerShot through the bridge…");
      for (const [k, name] of [["powerblow", "PowerBlow R1"], ["powershot", "PowerShot"]]) {
        if (lab.kinds.has(k)) continue;
        if (lab.ws && lab.ws.readyState === 1 && !link.lost.has(k)) this.opening.add(k);
        lab.send({ op: "connect", name, allow_long: $("labLong").checked });
      }
      this.onDevices();
      return;
    }
    // The engine may still be starting when the page opens: retry for about a minute.
    for (let i = 0; i < 40; i++) {
      if (await bp.connect(i > 0)) { await bp.scan(true); return; }
      await sleep(1500);
    }
    log("error", "Intiface engine not reachable at " + $("bpUrl").value);
  },

  suckChan: null, vibeChan: null,
  // Until when a full release holds the valve open. A short puff sent meanwhile could replace it (same
  // command, shorter time) and end the release early, so the down button checks this first.
  fullVentUntil: 0,
  once(key, msg) { if (!this.warned[key]) { this.warned[key] = true; log("drive", msg); } },

  // ---- suction (PowerBlow)
  // hand: pumping by hand, which the time limit and the rest never refuse (see safety.handUntil).
  pump(level01, ms = 700, why = "", hand = false) {
    if (hand) safety.hand(ms); else if (safety.blocked()) return false;
    level01 = clamp(level01, 0.01, bp.limSuck());
    if (!safety.suckSince) safety.suckSince = performance.now();
    this.state.suck = "pump"; this.state.level = level01; this.fullVentUntil = 0; this.meter();
    this.suckChan.push({ kind: "pump", level01, ms, why, hand });
    return true;
  },
  hold(why = "") {
    if (this.state.suck === "released") return;
    safety.handEnd();
    this.state.suck = "hold"; this.meter();
    this.suckChan.push({ kind: "hold", why });
  },
  // Full release: pump off and open the valve for `ms`. Partial: one vent burst of `ms`, vacuum stays (mostly).
  release(why = "", ms = 1500, intensity = 255, partial = false) {
    // Rough estimate only, to tune once the bench test (PB-2) has numbers: each vent lets out a share of
    // what's left, about 28% for 100 ms. The release model gave 7-40% per 50 ms depending on trapped air.
    if (partial) { if (this.state.suck === "pump") this.state.suck = "hold"; this.state.level *= Math.exp(-ms / VENT_TAU_MS); }
    else { safety.suckSince = null; safety.handUntil = 0; this.state.suck = "released"; this.state.level = 0; this.fullVentUntil = performance.now() + ms; }
    this.meter();
    this.suckChan.push({ kind: partial ? "vent" : "release", ms, intensity, why });
  },
  // Shut the valve (Tri_Player's 0x1402 00 04). Direct only; Intiface has no such command.
  closeValve(why = "shut valve") { this.suckChan.push({ kind: "close", why }); },
  async sendSuck(c) {
    if (this.backend === "direct") {
      if (!lab.kinds.has("powerblow")) return;
      const W = (char, bytes, note) => lab.send({ op: "write", dev: "powerblow", char, hex: lab.hx(...bytes), response: lab.resp(), note });
      if (c.kind === "pump") {
        if (!c.hand && safety.blocked()) return;
        if (this.valveMaybeOpen) { W("1402", [0x00, 0x04], "close valve"); this.valveMaybeOpen = false; }
        // 0x1401 [level, time in 50 ms units]: the pump stops by itself when the time runs out,
        // so a dropped page never leaves it running for long.
        W("1401", [Math.max(1, Math.round(c.level01 * 255)), lab.ticks(Math.min(c.ms, 4000))], c.why);
      } else if (c.kind === "close") {
        W("1402", [0x00, 0x04], c.why); this.valveMaybeOpen = false;
      } else if (c.kind === "hold") {
        W("1401", [0x00, 0x01], c.why || "pump off (hold)");
      } else if (c.kind === "vent") {
        W("1402", [c.intensity, lab.ticks(c.ms)], c.why || "vent");
        this.valveMaybeOpen = true;
      } else {
        W("1401", [0x00, 0x01], "pump off");
        W("1402", [c.intensity || 0xff, lab.ticks(c.ms || 1500)], c.why || "release");
        this.valveMaybeOpen = true;
      }
      return;
    }
    const d = bp.pb(); if (!d) return;
    if (c.kind === "pump") {
      const f = bp.feat(d.dev, "Constrict"); const hi = f ? f.output("Constrict").valueRange[1] : 255;
      await bp.setSuck(d, Math.max(1, Math.round(c.level01 * hi)), c.why, c.hand);
    } else if (c.kind === "close") {
      // nothing to send: Intiface's release already handles the valve
    } else if (c.kind === "hold") {
      this.once("hold", "Intiface can't hold with the pump off: the pump keeps running (up to 12.75 s from the last level) until the next release. Use Direct output for holds.");
    } else {
      if (c.kind === "vent") this.once("vent", "Intiface can't release part of the vacuum: staged releases become full releases. Use Direct output for staged releases.");
      await bp.setSuck(d, 0, c.why);
    }
  },

  // ---- vibration (PowerShot, two motors)
  // Percent of the range where the motor really turns → the 0..100 level to send. The motors don't start
  // from the bottom: PS-1 on one PowerShot had motor 1 turning from 25 and motor 2 from 35.
  // So 0 is off, and 1-100% is spread over start..100. "Max vibration" caps the percentage first.
  motorLevel(i, x01) {
    x01 = Math.min(x01, bp.limVibe());
    if (x01 <= MOTOR_OFF) return 0;
    const start = $("psScale").checked ? num(i ? "psStart2" : "psStart1", i ? 35 : 25) : 0;
    return Math.max(1, Math.round(start + x01 * (100 - start)));
  },
  vibe(a01, b01, force = false) {
    a01 = clamp(a01, 0, 1); b01 = clamp(b01, 0, 1);
    // Skip tiny changes, but never the step to or from off: that would leave a motor running after a fade-out.
    const same = (n, o) => Math.abs(n - o) < 0.01 && (n > MOTOR_OFF) === (o > MOTOR_OFF);
    if (!force && same(a01, this.state.a) && same(b01, this.state.b)) return;
    this.state.a = a01; this.state.b = b01; this.meter();
    this.vibeChan.push({ kind: "vibe", a: a01, b: b01 });
  },
  async sendVibe(c) {
    if (this.backend === "direct") {
      if (!lab.kinds.has("powershot")) return;
      // 0x1801 [01 00 00 M1 M2 00], M in 0..100.
      lab.send({ op: "write", dev: "powershot", char: "1801", hex: lab.hx(1, 0, 0, this.motorLevel(0, c.a), this.motorLevel(1, c.b), 0), response: lab.resp(), note: "" });
      await sleep(80);   // at most ~12 writes a second; newer values replace queued ones meanwhile
      return;
    }
    const d = bp.ps(); if (!d) return;
    await bp.setVibe(d, 0, c.a * 100);
    await bp.setVibe(d, 1, c.b * 100);
  },

  clearQueues() { this.suckChan.clear(); this.vibeChan.clear(); },
  stop(why = "stop") {
    this.clearQueues();
    if (this.state.suck !== "released") this.release(why, 1500);
    this.vibe(0, 0, true);
  },
  // Lane-heading meter: the level, and the highest recent level held for 0.9 s before it falls.
  peaks: {},
  vu(id, v) {
    const el = $(id), k = el.querySelector(".peak"), p = this.peaks[id] || (this.peaks[id] = { v: 0, now: 0, n: 0, wait: false });
    p.now = v; el.style.setProperty("--v", v * 100 + "%");
    const put = (x, fall) => { p.v = x; k.classList.toggle("fall", fall); el.style.setProperty("--p", x * 100 + "%"); };
    if (v >= p.v) { put(v, false); p.n++; p.wait = false; }
    if (v < p.v && !p.wait) { p.wait = true; const n = p.n; sleep(900).then(() => { if (n === p.n) { p.wait = false; put(p.now, true); } }); }
  },
  meter() {
    const s = this.state;
    const pct = Math.round(s.level * 100);
    for (const el of [$("mSuck"), $("tlSuck")]) pill(el, s.suck === "pump" ? `pumping ${pct}%` : s.suck === "hold" ? `holding ~${pct}%` : s.suck, s.suck === "pump" ? "warn" : s.suck === "hold" ? "ok" : "");
    $("mSuckBar").style.width = (s.suck === "released" ? 0 : s.level * 100) + "%";
    const a = Math.min(s.a, bp.limVibe()), b = Math.min(s.b, bp.limVibe());   // Max vibration applied: what is sent
    $("mA").style.width = a * 100 + "%"; $("mB").style.width = b * 100 + "%";
    const suck = s.suck === "released" ? 0 : s.level, P = (x) => Math.round(x * 100) + "%";
    this.vu("vuS", suck); this.vu("vuA", a); this.vu("vuB", b);
    $("vuVV").textContent = `${P(a)}\n${P(b)}`;
    // The Devices tab's sliders show what is really being sent, whoever is driving the motors.
    if ($("dM1")) { $("dM1").value = Math.round(s.a * 100); $("dM2").value = Math.round(s.b * 100); direct.show(); }
  },
};
drive.suckChan = new Chan("suction", (c) => drive.sendSuck(c));
drive.vibeChan = new Chan("vibration", (c) => drive.sendVibe(c));

// Map a 0..1 "suction amount" (motion, recorded or imported curves) to PowerBlow commands, as
// ToyControl does for funscripts: below `rel` % the valve opens, up to `hold` % the vacuum is
// held, above that the pump runs at a level between `min` and `max` %. `st` carries the band.
function suctionFromAmount(a, p, st, why) {
  const rel = p.rel / 100, hold = Math.max(rel, p.hold / 100), t = performance.now();
  const band = a < rel ? "release" : a < hold ? "hold" : "pump";
  if (band === "release" && st.band !== "release") drive.release(why + ": release", 800);
  else if (band === "hold" && st.band === "pump") drive.hold(why + ": hold");
  else if (band === "pump") {
    const lvl = (p.min + (p.max - p.min) * (hold >= 1 ? 1 : (a - hold) / (1 - hold))) / 100;
    // Direct pumps run in short slices (600 ms), so keep them topped up; Intiface pumps run on.
    const refresh = drive.backend === "direct" ? 400 : 2000;
    if (st.band !== "pump" || (lvl > (st.lvl || 0) + 0.03 && t - st.at > 250) || t - st.at > refresh) {
      drive.pump(lvl, 600, st.band !== "pump" ? why + ": pump" : ""); st.at = t; st.lvl = lvl;
    }
  }
  if (band !== "pump") st.lvl = 0;
  st.band = band;
}
