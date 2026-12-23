"use strict";
// Devices tab, Direct output: manual control of everything known on the two devices, through the
// bridge. (With Intiface output the tab shows the Buttplug device cards instead.)
//   PowerBlow: pump at a level for a time or while held, hold (pump off), release, vent bursts, shut
//   the valve, LED ring colour (its 4th byte, meant for white, does nothing visible: PB-10), battery, firmware, and the two buttons (js/buttons.js).
//   PowerShot: both motors, linked or separate, battery.

const IDLE_LED = [0, 0, 255, 0];   // the PowerBlow is blue by itself when connected; off would look like it lost power
// The LED goes off after this long with no PowerBlow command or button press, to save battery (its draw is
// unmeasured). PB-10 confirmed on the real device that a 0x1601 write of zero colour turns it off.
const LED_IDLE_MS = 5 * 60 * 1000;
const direct = {
  battery: {}, firmware: {}, holdTimer: null,
  ledAt: 0, ledHex: "00 00 ff 00", ledDimmed: false,   // ledHex: the last colour asked for, to put back after idle

  render() {
    if (!$("dirPB")) return;
    const on = drive.backend === "direct";
    $("bpOnly").hidden = on; $("devices").hidden = on;
    for (const id of ["dirPB", "dirPS", "dirBtn"]) $(id).hidden = !on;
    if (!on) { $("dPbHead").textContent = "PowerBlow"; $("dPsHead").textContent = "PowerShot"; for (const id of ["dirPB", "dirPS", "dirBtn"]) $(id).innerHTML = ""; return; }
    const pb = lab.kinds.has("powerblow"), ps = lab.kinds.has("powershot");
    const bat = (k) => (this.battery[k] !== undefined ? `battery ${this.battery[k]}%` : "battery ?");
    const tip = (t) => `<span class="tip" tabindex="0" data-tip="${t}">i</span>`;
    const head = (name, k, c, id, more) => `${name} <span class="pill ${c ? "ok" : ""}">${c ? "connected" : "not connected"}</span>
      <button class="pill" id="${id}" data-a="bat" data-d="${k}" title="Click to read it again (it also updates every 5 minutes)">${bat(k)}</button>${more}`;
    const ctl = (label, t, id, min, max, step, val, unit, attr = "", extra = "") => `<div class="ctl"><label for="${id}">${label}${t ? " " + tip(t) : ""}</label>
      <input id="${id}" type="range" min="${min}" max="${max}" step="${step}" value="${val}" data-num ${attr}><span class="unit">${unit}</span>${extra}</div>`;
    const off = (c) => (c ? "" : `<p class="small">Switch it on, then press <b>Connect devices</b> at the top.</p>`);
    $("dPbHead").innerHTML = head("PowerBlow", "powerblow", pb, "dPbBat", `<button class="pill" id="dPbFw" data-a="fw" data-d="powerblow" title="Click to read the firmware version">${this.firmware.powerblow || "firmware ?"}</button>`);
    $("dPsHead").innerHTML = head("PowerShot", "powershot", ps, "dPsBat", "");
    $("dirPB").innerHTML = `${off(pb)}
      <div class="sub"><h3>Suction</h3>
        ${ctl("Level", "Pump strength, limited by Max suction. It is not a vacuum target: the PowerBlow has no pressure sensor.", "dLvl", 1, 100, 1, this.lvl || 50, "%", "", `<span class="note" id="dLvlV"></span>`)}
        ${ctl("Pump for", "", "dMs", 200, 30000, 100, this.ms || 1500, "s", 'data-div="1000"')}
        <div class="row"><button data-a="pump" class="primary">Pump</button><button id="dHoldPump" class="hold">Hold to pump</button>
          <button data-a="hold">Pump off, keep suction</button><button data-a="release" class="danger">Release</button>
          ${tip("Pump runs for the time above. Hold to pump runs while you hold the button and keeps the vacuum when you let go, like the up button on the device.")}</div></div>
      <div class="sub"><h3>Valve</h3>
        ${ctl("Vent for", "Opens the valve briefly to let some vacuum out. How much is what Test lab PB-2 measures.", "dVent", 50, 1000, 50, this.vent || 100, "ms")}
        <div class="row"><button data-a="vent">Vent burst</button><button data-a="shut" title="Sends 00 04">Shut valve</button></div></div>
      <div class="sub"><h3>LED ring</h3>
        <div class="row"><input id="dLed" type="color" value="${this.led || "#ff3070"}">
          <button data-a="led">Set colour</button><button data-a="ledidle">Back to blue</button><button data-a="ledoff">Off</button></div></div>`;
    $("dirPS").innerHTML = `${off(ps)}
      <div class="sub"><h3>Motors ${tip("Limited by Max vibration. Boxes: type a value and press Enter.")}</h3>
        ${ctl("Motor 1", "", "dM1", 0, 100, 1, Math.round(drive.state.a * 100), "%", "data-live", `<span class="note" id="dM1V"></span>`)}
        ${ctl("Motor 2", "", "dM2", 0, 100, 1, Math.round(drive.state.b * 100), "%", "data-live", `<span class="note" id="dM2V"></span>`)}
        <div class="row"><label><input id="dLink" type="checkbox" ${this.link === false ? "" : "checked"}> Link motors</label><button data-a="vstop" class="danger">Stop motors</button></div></div>
      <div class="warnbox" style="margin:10px 0 0"><b>The PowerShot's own button starts the motors without telling this page,</b> so it can show 0% while running. Hold that button to switch it off; whether Esc stops it is untested.</div>`;
    $("dirBtn").innerHTML = `<div class="sub">${buttons.html(tip, ctl)}</div>`;
    // Nothing to send to: grey the device controls out. Button settings stay editable.
    const grey = (sel) => document.querySelectorAll(sel).forEach((el) => { el.disabled = true; });
    if (!pb) grey("#dPbHead button, #dirPB [data-a], #dHoldPump");
    if (!ps) grey("#dPsHead button, #dirPS [data-a], #dM1, #dM2");
    numBoxes($("bp"));
    this.bind();
  },

  bind() {
    // Say so when a Max slider in the top bar holds the value back.
    const cap = (id, lim) => (+$(id).value > +$(lim).value ? `limited to ${$(lim).value}%` : "");
    const show = this.show = () => {
      if (!$("dLvl")) return;
      $("dLvlV").textContent = cap("dLvl", "limSuck");
      for (const id of ["dLvl", "dMs", "dVent", "dM1", "dM2"]) $(id).syncNum();
      $("dM1V").textContent = cap("dM1", "limVibe"); $("dM2V").textContent = cap("dM2", "limVibe");
      this.lvl = +$("dLvl").value; this.ms = +$("dMs").value; this.vent = +$("dVent").value; this.led = $("dLed").value;
    };
    for (const id of ["dLvl", "dMs", "dVent", "dLed"]) $(id).oninput = show;
    show();
    const lvl = () => +$("dLvl").value / 100;
    const act = {
      // One command runs the pump for at most 4 s (bridge.py refuses more, so a lost page can't leave it running).
      // Longer runs are sent as short overlapping slices, like Hold to pump.
      pump: () => {
        const ms = +$("dMs").value, why = `manual pump ${$("dLvl").value}% for ${(ms / 1000).toFixed(1)} s`;
        this.stopHold();
        if (ms <= 4000) drive.pump(lvl(), ms, why, true); else this.runPump(lvl, why, performance.now() + ms);
      },
      hold: () => { this.stopHold(); drive.hold("manual hold"); },
      release: () => { this.stopHold(); drive.release("manual release", 1500); },
      vent: () => { this.stopHold(); drive.release(`manual vent ${$("dVent").value} ms`, +$("dVent").value, 255, true); },
      shut: () => drive.closeValve("manual: shut valve"),
      led: () => { const c = $("dLed").value; this.write("powerblow", "1601", [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16), 0], "LED"); },
      ledidle: () => this.write("powerblow", "1601", IDLE_LED, "LED back to blue"),
      ledoff: () => this.write("powerblow", "1601", [0, 0, 0, 0], "LED off"),
      bat: (d) => lab.send({ op: "read", char: "2a19", dev: d }),
      fw: (d) => lab.send({ op: "read", char: "2a26", dev: d }),
      vstop: () => { $("dM1").value = 0; $("dM2").value = 0; show(); drive.vibe(0, 0, true); },
    };
    $("bp").querySelectorAll("[data-a]").forEach((b) => b.onclick = () => act[b.dataset.a](b.dataset.d));
    // Hold to pump: short overlapping pump slices while pressed (as the timeline does), hold on release.
    const hp = $("dHoldPump");
    hp.onpointerdown = (e) => {
      hp.setPointerCapture(e.pointerId); this.stopHold();
      this.runPump(lvl, "hold-to-pump");
    };
    hp.onpointerup = hp.onpointercancel = () => { if (this.holdTimer) { this.stopHold(); drive.hold("hold-to-pump let go"); } };
    const motors = (src) => {
      if ($("dLink").checked) { const v = src.value; $("dM1").value = v; $("dM2").value = v; }
      show(); drive.vibe(+$("dM1").value / 100, +$("dM2").value / 100);
    };
    $("dM1").oninput = () => motors($("dM1")); $("dM2").oninput = () => motors($("dM2"));
    $("dLink").onchange = () => { this.link = $("dLink").checked; };
    buttons.bind();
  },
  write(dev, char, bytes, note) {
    if (!lab.kinds.has(dev)) { log("error", `${dev} not connected`); return; }
    lab.send({ op: "write", dev, char, hex: lab.hx(...bytes), response: lab.resp(), note });
  },
  // Pump by hand until stopHold(), or until `end`. Never carries on by itself after a lost link.
  runPump(lvl, why, end = Infinity) {
    const slice = (w) => drive.pump(lvl(), Math.max(50, Math.min(700, end - performance.now())), w, true);
    slice(why);
    this.holdTimer = every(450, () => {
      if (!drive.hasPB()) this.stopHold();
      else if (performance.now() >= end) { this.stopHold(); drive.hold("manual pump finished"); }
      else slice("");
    });
  },
  stopHold() { if (this.holdTimer) { cancelEvery(this.holdTimer); this.holdTimer = null; } },
  stop() {   // stop-all: end hold-to-pump and zero the sliders (the devices themselves are stopped by stopAll)
    this.stopHold(); buttons.stop();
    for (const id of ["dM1", "dM2"]) if ($(id)) $(id).value = 0;
    if (this.show) this.show();
  },

  // Sees every message after it has gone to the bridge (lab.send), so a release is never delayed by the LED.
  activity(o) {
    if (o.idle) return;                                  // the idle timer's own LED writes
    const colour = o.op === "write" && o.char === "1601";
    if (!colour && !(o.op === "release" || o.op === "seq" || (o.op === "write" && ["1401", "1402"].includes(o.char)))) return;
    this.ledAt = performance.now();
    const wake = this.ledDimmed && !colour;
    if (colour) this.ledHex = o.hex;
    this.ledDimmed = false;
    if (wake && lab.kinds.has("powerblow")) this.idleLed(this.ledHex, "LED back on");
  },
  idleLed(hex, note) { lab.send({ op: "write", dev: "powerblow", char: "1601", hex, response: lab.resp(), note, idle: true }); },
  idleCheck() {
    // Suction that is pumping or held counts as in use, however long since the last command.
    if (this.ledDimmed || !lab.kinds.has("powerblow") || drive.state.suck !== "released" || performance.now() - this.ledAt < LED_IDLE_MS) return;
    this.idleLed("00 00 00 00", "LED off: idle");
    this.ledDimmed = true;
  },

  // Bridge messages: battery, firmware and button notifications.
  onmsg(m) {
    if (m.ev === "read" && m.char === "2a19" && m.dev) { this.battery[m.dev] = m.value[0]; drive.onDevices(); const el = $(m.dev === "powerblow" ? "dPbBat" : "dPsBat"); if (el) el.textContent = `battery ${m.value[0]}%`; }
    if (m.ev === "read" && m.char === "2a26" && m.dev) { this.firmware[m.dev] = "firmware " + String.fromCharCode(...m.value); if ($("dPbFw")) $("dPbFw").textContent = this.firmware[m.dev]; }
    if (m.ev === "notify" && m.char === "1500") { log("button", `PowerBlow button: ${m.hex}`); buttons.handle(m.hex); this.activity({ op: "release" }); }   // any press counts, mapped or not
    if (m.ev === "connected" && m.kind) {
      lab.send({ op: "read", char: "2a19", dev: m.kind });   // battery on connect
      if (m.kind === "powerblow") lab.send({ op: "notify", char: "1500", dev: "powerblow", on: true });   // button messages
      // The LED ignores 0x1601 until this start-up command (Test lab PB-10); suction and buttons don't need it.
      // Sent on every connect, because a power cycle may forget it. Then back to blue, its own resting colour.
      if (m.kind === "powerblow") { this.write("powerblow", "1902", [0x00, 0x32, 0, 0, 0], "start-up command (enables the LED)"); this.write("powerblow", "1601", IDLE_LED, "LED resting blue"); }
    }
  },
};
every(15000, () => direct.idleCheck());
// Battery every 5 minutes for whatever is connected.
every(300000, () => { for (const k of lab.kinds) lab.send({ op: "read", char: "2a19", dev: k }); });
