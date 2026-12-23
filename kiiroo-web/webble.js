"use strict";
// Stands in for bridge.py: speaks the same messages as its WebSocket, but reaches the devices with the
// browser's own Bluetooth (Web Bluetooth). So the rest of the app runs unchanged.
//
// The one thing it can't do is outlive the page. bridge.py releases the PowerBlow when the page closes; here
// a closed or crashed tab can leave the suction on. guard() below asks before closing and tries a last release.
const WB = {
  KINDS: { powerblow: "PowerBlow", powershot: "PowerShot" },
  // The browser only shows a page the services it asked for.
  SERVICES: [0x1400, 0x1500, 0x1600, 0x1700, 0x1900, 0x180a, 0x180f],
  MAX_TICKS: 80,                    // one suction command runs at most 4 s unless "allow long" is on
  RECOVER_MS: 30 * 60 * 1000,       // keep reconnecting this long after a lost link
  CONNECT_MS: 8000,
  short: (u) => (/^0000[0-9a-f]{4}-0000-1000-8000-00805f9b34fb$/.test(u) ? u.slice(4, 8) : u),
  full: (s) => { s = s.toLowerCase().replace(/^0x/, ""); return s.length <= 4 ? `0000${s.padStart(4, "0")}-0000-1000-8000-00805f9b34fb` : s; },
  hex: (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join(" "),
  bytes: (h) => new Uint8Array((h.replace(/\s+/g, "").match(/../g) || []).map((x) => parseInt(x, 16))),
  kindOf: (name) => Object.keys(WB.KINDS).find((k) => (name || "").toLowerCase().startsWith(k)) || "",
  bytesOf: (v) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength),
  within: (p, ms, what) => Promise.race([p, sleep(ms).then(() => { throw new Error(what); })]),
};

class WebBridge {
  constructor() {
    this.readyState = 0; this.t0 = performance.now();
    this.devs = {}; this.known = {}; this.recovery = {}; this.opening = new Set();
    this.epoch = 0; this.allowLong = false; this.current = ""; this.want = new Set();
    this.sim = WBSim.on;      // sim.js, ?sim=1
    this.bt = this.sim ? WBSim.bluetooth : navigator.bluetooth;
    setTimeout(() => { this.readyState = 1; this.onopen?.(); this.out({ ev: "hello", fake: this.sim }); }, 0);
    this.guard();
  }
  ms() { return Math.round((performance.now() - this.t0) * 10) / 10; }
  out(m) { this.onmessage?.({ data: JSON.stringify({ t: this.ms(), ...m }) }); }
  // Handled at once, not queued: a chooser may only be opened from the click itself.
  send(text) { const m = JSON.parse(text); this.handle(m).catch((e) => this.out({ ev: "error", msg: `${e.name}: ${e.message}` })); }

  async handle(m) {
    switch (m.op) {
      case "attach": return this.out({ ev: "attached", reattached: false, devices: [], recovering: [] });
      case "scan": return this.out({ ev: "scan", devices: Object.values(this.known).map((d) => ({ name: d.name, rssi: "?" })) });
      case "connect": this.allowLong = !!m.allow_long; return this.askConnect(WB.kindOf(m.name));
      case "disconnect": return this.disconnect(m.dev);
      case "write": return this.write(m.char, WB.bytes(m.hex), m.response !== false, m.note || "", m.dev);
      case "read": return this.read(m.char, m.dev);
      case "notify": return this.notify(m.char, m.on !== false, m.dev);
      case "seq": return this.seq(m.steps, m.id || "");
      case "release": this.epoch++; return this.release("page");
      case "allow_long": this.allowLong = !!m.on; return this.out({ ev: "info", msg: `allow_long=${this.allowLong}` });
      case "detach": return;
      case "sim_drop": if (this.sim) WBSim.drop(m.dev, m.away ?? 2); return;
      case "sim_button": if (this.sim) WBSim.button(m.hex); return;
      default: this.out({ ev: "error", msg: `unknown op "${m.op}"` });
    }
  }

  // ---- connecting
  // "Connect devices" asks for both at once. The browser allows one chooser per click, so requests made in the
  // same moment share it: pick one device, then press the button again for the other.
  askConnect(kind) {
    if (!kind || this.opening.has(kind) || this.devs[kind]) return;
    if (this.recovery[kind]) return this.out({ ev: "recovering", kind, msg: `${WB.KINDS[kind]}: already reconnecting` });
    if (!this.bt) return this.out({ ev: "error", kind, msg: "This browser can't use Bluetooth from a page. Use Chrome or Edge; in Brave, turn on brave://flags/#brave-web-bluetooth-api" });
    this.want.add(kind);
    if (this.want.size === 1) queueMicrotask(() => { const w = [...this.want]; this.want.clear(); this.open(w); });
  }
  async open(kinds) {
    kinds.forEach((k) => this.opening.add(k));
    const fresh = kinds.filter((k) => !this.known[k]);
    const jobs = kinds.filter((k) => this.known[k]).map((k) => this.openKnown(k));   // no chooser needed again on this page
    if (fresh.length) jobs.push(this.choose(fresh));
    await Promise.all(jobs);
    kinds.forEach((k) => this.opening.delete(k));
  }
  async choose(kinds) {
    const fail = (ks, why) => ks.forEach((kind) => { this.opening.delete(kind); this.out({ ev: "error", kind, msg: `${WB.KINDS[kind]}: ${why}` }); });
    let device;
    try {
      const names = kinds.flatMap((k) => [WB.KINDS[k], WB.KINDS[k].toUpperCase()]);
      device = await this.bt.requestDevice({ filters: names.map((namePrefix) => ({ namePrefix })), optionalServices: WB.SERVICES });
    } catch (e) {
      // A blocked browser rejects with the same error as closing the chooser, without ever showing one. Ask which it was.
      if (e.name === "NotFoundError" && this.bt.getAvailability && !(await this.bt.getAvailability().catch(() => true))) {
        fail(kinds, "the browser is blocking Bluetooth, so no chooser appeared. In Brave, set brave://flags/#brave-web-bluetooth-api to Enabled and relaunch. Then check System Settings > Privacy & Security > Bluetooth allows the browser");
        return;
      }
      fail(kinds, e.name === "NotFoundError" ? "nothing chosen. Is it on, and not connected to another app?" : e.name === "SecurityError" ? "press Connect devices to choose it" : e.message);
      return;
    }
    const kind = WB.kindOf(device.name);
    if (!kinds.includes(kind)) { fail(kinds, `"${device.name}" is not a device this page knows`); return; }
    this.known[kind] = device;
    fail(kinds.filter((k) => k !== kind), "press Connect devices again to choose it");
    await this.openKnown(kind);
  }
  async openKnown(kind) {
    try { await this.link(kind); this.announce(kind); }
    catch (e) { delete this.known[kind]; this.out({ ev: "error", kind, msg: `${WB.KINDS[kind]}: could not connect (${e.message}). Press Connect devices to choose it again` }); }
  }
  // Connect, list the characteristics and put the device in a safe state. Every new link starts with a full release
  // or motors off: it may still hold suction from a dropped link or a closed page.
  async link(kind) {
    const device = this.known[kind], d = { kind, name: device.name, device, chars: {}, gatt: [], running: false, waiting: [], subs: {} };
    d.onlost = () => this.lost(d);
    try {
      const server = await WB.within(device.gatt.connect(), WB.CONNECT_MS, "no answer");
      device.addEventListener("gattserverdisconnected", d.onlost);
      await WB.within((async () => {
        for (const s of await server.getPrimaryServices()) for (const c of await s.getCharacteristics()) {
          const id = WB.short(c.uuid), p = c.properties;
          d.chars[id] ??= c;
          d.gatt.push({ service: WB.short(s.uuid), char: id, props: [["read", p.read], ["write-without-response", p.writeWithoutResponse], ["write", p.write], ["notify", p.notify], ["indicate", p.indicate]].filter((x) => x[1]).map((x) => x[0]) });
        }
      })(), WB.CONNECT_MS, "could not read its services");
      this.devs[kind] = d; this.current = kind;
      if (!await this.safe(d, "on connect")) throw new Error("connected, but the release did not go through");
    } catch (e) {
      if (this.devs[kind] === d) delete this.devs[kind];
      device.removeEventListener("gattserverdisconnected", d.onlost);
      try { device.gatt.disconnect(); } catch (_) {}
      throw e;
    }
  }
  announce(kind, extra = {}) { const d = this.devs[kind]; if (d) this.out({ ev: "connected", kind, name: d.name, gatt: d.gatt, fake: this.sim, ...extra }); }

  // ---- lost links
  lost(d) {
    if (this.devs[d.kind] !== d) return;      // a disconnect we asked for, or an older link
    delete this.devs[d.kind]; this.epoch++; this.dropWaiting(d, () => true);
    d.device.removeEventListener("gattserverdisconnected", d.onlost);
    this.recover(d.kind);
  }
  async recover(kind) {
    if (this.recovery[kind]) return;
    const me = this.recovery[kind] = {}, name = WB.KINDS[kind], t = performance.now(); let last = "";
    this.out({ ev: "disconnected", kind, lost: true, msg: `${name}: Bluetooth link lost, reconnecting to release it` });
    while (performance.now() - t < WB.RECOVER_MS) {
      try {
        await this.link(kind);
        if (this.recovery[kind] !== me) { await this.disconnect(kind); return; }
        delete this.recovery[kind];
        this.announce(kind, { recovered: true, after_s: Math.round((performance.now() - t) / 100) / 10 });
        return;
      } catch (e) { if (e.message !== last) { last = e.message; this.out({ ev: "recovering", kind, msg: `${name}: ${last}; still trying` }); } }
      await sleep(1000);
      if (this.recovery[kind] !== me) return;
    }
    delete this.recovery[kind];
    this.out({ ev: "recover_failed", kind, msg: `${name}: gave up reconnecting. If it still holds suction, break the seal by hand` });
  }

  // ---- reads and writes
  // The browser refuses a second operation on a device while one is running, so each device has a queue.
  // Pump, valve and motor writes go ahead of "low" ones (LED, reads), so a release never waits for a colour change.
  queue(d, tag, fn) {
    return new Promise((resolve, reject) => { d.waiting.push({ tag, fn, resolve, reject }); this.run(d); });
  }
  async run(d) {
    if (d.running) return;
    d.running = true;
    while (d.waiting.length) {
      const i = Math.max(0, d.waiting.findIndex((j) => j.tag !== "low")), [job] = d.waiting.splice(i, 1);
      try { job.resolve(await WB.within(job.fn(), 5000, "no answer")); } catch (e) { job.reject(e); }
    }
    d.running = false;
  }
  dropWaiting(d, which) { for (const j of d.waiting.filter((x) => which(x.tag))) { d.waiting.splice(d.waiting.indexOf(j), 1); j.reject(new Error("dropped: stopped")); } }
  pick(char, dev) {
    if (dev) return this.devs[dev];
    const have = Object.values(this.devs).filter((d) => d.chars[char]);
    return have.find((d) => d.kind === this.current) || have[0];
  }
  async write(char, data, response, note, dev) {
    char = WB.short(WB.full(char)); const hex = WB.hex(data), d = this.pick(char, dev);
    if (!d) { this.out({ ev: "error", char, hex, dev, msg: dev ? `${dev} not connected` : `no connected device has ${char}` }); return false; }
    if (d.kind === "powerblow" && char === "1401" && data[0] > 0 && data[1] > WB.MAX_TICKS && !this.allowLong) {
      this.out({ ev: "refused", char, hex, dev: d.kind, msg: `suction time byte ${data[1]} > ${WB.MAX_TICKS} (4 s) refused; enable 'allow long'` }); return false;
    }
    const c = d.chars[char];
    if (!c) { this.out({ ev: "error", char, hex, dev: d.kind, msg: "characteristic not found on this device" }); return false; }
    const t = this.ms(), starts = (char === "1401" && data[0] > 0) || (char === "1801" && (data[3] > 0 || data[4] > 0));
    try {
      await this.queue(d, starts ? "start" : /^1[69]/.test(char) ? "low" : "", () => (response ? c.writeValueWithResponse(data) : c.writeValueWithoutResponse(data)));
      this.out({ ev: "write", char, hex, response, t, dev: d.kind, done_ms: Math.round((this.ms() - t) * 10) / 10, note }); return true;
    } catch (e) {
      if (e.message !== "dropped: stopped") this.out({ ev: "error", char, hex, response, dev: d.kind, msg: `${e.name}: ${e.message}`, note });
      return false;
    }
  }
  async read(char, dev) {
    char = WB.short(WB.full(char)); const d = this.pick(char, dev);
    if (!d || !d.chars[char]) return this.out({ ev: "error", char, msg: "characteristic not found on a connected device" });
    try { const v = WB.bytesOf(await this.queue(d, "low", () => d.chars[char].readValue())); this.out({ ev: "read", char, dev: d.kind, hex: WB.hex(v), value: [...v] }); }
    catch (e) { this.out({ ev: "error", char, dev: d.kind, msg: `read ${e.name}: ${e.message}` }); }
  }
  async notify(char, on, dev) {
    char = WB.short(WB.full(char)); const d = this.pick(char, dev), c = d?.chars[char];
    if (!c) return this.out({ ev: "error", char, msg: "characteristic not found on a connected device" });
    try {
      if (d.subs[char]) { c.removeEventListener("characteristicvaluechanged", d.subs[char]); delete d.subs[char]; }
      if (on) {
        d.subs[char] = (e) => this.out({ ev: "notify", char, dev: d.kind, hex: WB.hex(WB.bytesOf(e.target.value)) });
        await this.queue(d, "", () => c.startNotifications());
        c.addEventListener("characteristicvaluechanged", d.subs[char]);
      } else await this.queue(d, "", () => c.stopNotifications());
      this.out({ ev: on ? "subscribed" : "unsubscribed", char, dev: d.kind });
    } catch (e) { this.out({ ev: "error", char, dev: d.kind, msg: `notify ${e.name}: ${e.message}` }); }
  }
  async seq(steps, id) {
    const epoch = this.epoch;
    for (const s of steps) {
      if (this.epoch !== epoch) { this.out({ ev: "info", msg: "sequence stopped (release or lost link)" }); break; }
      if (s.write) await this.write(s.write, WB.bytes(s.hex), s.response !== false, s.note || "", s.dev);
      if (s.wait_ms) await sleep(s.wait_ms);
    }
    this.out({ ev: "seq_done", id });
  }

  // ---- stopping
  async safe(d, why) {
    this.dropWaiting(d, (tag) => tag === "start");     // nothing queued may start it again
    if (d.kind === "powershot") return this.write("1801", new Uint8Array([1, 0, 0, 0, 0, 0]), true, `motors off (${why})`, d.kind);
    const off = await this.write("1401", new Uint8Array([0, 1]), true, `pump off (${why})`, d.kind);
    return await this.write("1402", new Uint8Array([0xff, 0xff]), true, `full release (${why})`, d.kind) && off;
  }
  release(why) { return Promise.all(Object.values(this.devs).map((d) => this.safe(d, why))); }
  async disconnect(kind) {
    for (const k of kind ? [kind] : Object.keys(WB.KINDS)) {
      delete this.recovery[k];
      const d = this.devs[k]; if (!d) continue;
      await this.safe(d, "disconnect");
      delete this.devs[k];                               // first, so it isn't taken for a lost link
      d.device.removeEventListener("gattserverdisconnected", d.onlost);
      try { d.device.gatt.disconnect(); } catch (_) {}
    }
    this.out({ ev: "disconnected", kind: kind || "", msg: "by request" });
  }
  // Leaving the page. The question is the real protection; the writes after it are a last try that may not arrive.
  guard() {
    addEventListener("beforeunload", (e) => {
      const risky = safety.suckSince !== null || drive.state.suck !== "released" || this.recovery.powerblow;
      if (drive.backend === "direct" && risky && (this.devs.powerblow || this.recovery.powerblow)) { e.preventDefault(); e.returnValue = ""; }
    });
    addEventListener("pagehide", () => {
      for (const d of Object.values(this.devs)) {
        const go = (c, b) => { try { d.chars[c]?.writeValueWithResponse(new Uint8Array(b)).catch(() => {}); } catch (_) {} };
        if (d.kind === "powershot") go("1801", [1, 0, 0, 0, 0, 0]); else { go("1402", [0xff, 0xff]); go("1401", [0, 1]); }
      }
    });
  }
}
