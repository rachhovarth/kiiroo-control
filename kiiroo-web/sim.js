"use strict";
// Pretend devices behind the browser's Bluetooth interface, for ?sim=1: tries everything out with no radio.
const WBSim = (() => {
  const on = new URLSearchParams(location.search).has("sim"), log = [], devices = {}, wait = (ms) => sleep(ms);   // the app's own timer: hidden tabs slow setTimeout to once a second
  const LAYOUT = {
    powerblow: ["PowerBlow R1", { "180f": { "2a19": "rn" }, "180a": { "2a26": "r" }, 1400: { 1401: "wn", 1402: "wn" }, 1500: { 1500: "n" }, 1600: { 1601: "wn" }, 1900: { 1902: "w" } }],
    powershot: ["PowerShot", { 1400: { 1801: "wn", "2a19": "rn", "2a26": "r" } }],
  };
  function make(kind) {
    const [name, layout] = LAYOUT[kind], dev = new EventTarget(); let busy = false;
    Object.assign(dev, { name, id: kind, away: 0, chars: {} });
    // Like a browser: one operation at a time, and none without a link.
    const op = async (f) => {
      if (!dev.gatt.connected) throw new DOMException("GATT Server is disconnected.", "NetworkError");
      if (busy) throw new DOMException("GATT operation already in progress.", "NetworkError");
      busy = true; try { await wait(15); if (!dev.gatt.connected) throw new DOMException("GATT Server is disconnected.", "NetworkError"); return f(); } finally { busy = false; }
    };
    const services = Object.entries(layout).map(([su, cs]) => ({ uuid: WB.full(su), getCharacteristics: () => op(() => Object.entries(cs).map(([cu, p]) => {
      const c = new EventTarget(); dev.chars[cu] = c;
      const w = (b) => op(() => { log.push({ t: performance.now(), dev: kind, char: cu, hex: WB.hex(new Uint8Array(b)) }); });
      return Object.assign(c, { uuid: WB.full(cu), properties: { read: p.includes("r"), write: p.includes("w"), notify: p.includes("n") }, writeValueWithResponse: w, writeValueWithoutResponse: w,
        readValue: () => op(() => new DataView(cu === "2a19" ? new Uint8Array([87]).buffer : new TextEncoder().encode("FAKE-1.0").buffer)), startNotifications: () => op(() => c), stopNotifications: () => op(() => c) });
    })) }));
    dev.gatt = { connected: false,
      connect: async () => { await wait(50); if (performance.now() < dev.away) throw new DOMException("Bluetooth Device is no longer in range.", "NetworkError"); dev.gatt.connected = true; return dev.gatt; },
      disconnect: () => { if (dev.gatt.connected) { dev.gatt.connected = false; dev.dispatchEvent(new Event("gattserverdisconnected")); } },
      getPrimaryServices: () => op(() => services) };
    return devices[kind] = dev;
  }
  return { on, log, devices,
    // Picks the first device asked for that isn't connected yet.
    bluetooth: { requestDevice: async (o) => { await wait(80); const k = Object.keys(LAYOUT).find((x) => o.filters.some((f) => LAYOUT[x][0].startsWith(f.namePrefix)) && !devices[x]?.gatt.connected); if (!k) throw new DOMException("User cancelled", "NotFoundError"); return devices[k] || make(k); } },
    drop(kind, away) { const d = devices[kind]; if (d) { d.away = performance.now() + away * 1000; d.gatt.disconnect(); } },
    button(hex) { const c = devices.powerblow?.chars["1500"]; if (c) { c.value = new DataView(WB.bytes(hex).buffer); c.dispatchEvent(new Event("characteristicvaluechanged")); } } };
})();
