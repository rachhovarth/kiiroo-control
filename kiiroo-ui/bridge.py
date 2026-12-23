# /// script
# requires-python = ">=3.11"
# dependencies = ["bleak>=0.22", "aiohttp>=3.9"]
# ///
"""Serve the Kiiroo control UI and a raw-BLE test bridge on http://127.0.0.1:8765.

Buttplug mode in the UI talks to Intiface Engine (ws://127.0.0.1:12345) directly;
this bridge is for Direct mode (timeline and Motion tab) and the Test lab, which
need raw GATT writes that Buttplug v4 no longer offers: holding suction with the
pump off, partial releases, exact pump times. One page can hold a PowerBlow and a
PowerShot at once. A BLE device accepts one central at a time, so stop the engine
(or disconnect the device in it) before using Direct mode, and vice versa.

  uv run --script bridge.py            real BLE (bleak)
  uv run --script bridge.py --fake     simulated PowerBlow and PowerShot, no radio

Safety: when the page disconnects or the bridge stops, a connected PowerBlow is
sent a full release first. A dropped BLE link leaves the vacuum in, and neither
its buttons nor switching it off lets it out (checked on a real device), so the bridge
keeps reconnecting for 30 minutes and releases it as soon as it gets through, even
if the page is closed. Every new connection starts with a full release. Suction writes (0x1401) are capped at 4 s
(time byte 80) unless the page sets allow_long.

Listens on 127.0.0.1 only.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import time
from pathlib import Path

from aiohttp import WSCloseCode, WSMsgType, web

HERE = Path(__file__).resolve().parent
NAMES = {"POWERBLOW R1": "powerblow", "POWERSHOT": "powershot"}
MAX_TICKS = 80
# Level 0 = pump off, the vacuum holds. Same bytes the page sends when the up button is let go.
PUMP_OFF = bytes([0x00, 0x01])
# A page that reloads itself for an update parks its devices here; if it isn't back within this
# long they're released and disconnected, as for a closed page.
PARK_SECONDS = 5
# After a lost link, keep trying to reconnect and release for this long.
RECOVER_SECONDS = 30 * 60
# Lost devices being reconnected: kind -> (session, task). Not in the session's own list because it
# has to outlive the page: closing the page must not leave the suction on.
RECOVERY: dict[str, tuple] = {}


def full(short: str) -> str:
    s = short.lower().removeprefix("0x")
    return f"0000{s.zfill(4)}-0000-1000-8000-00805f9b34fb" if len(s) <= 4 else s


def short(uuid: str) -> str:
    return uuid[4:8] if uuid.startswith("0000") and uuid.endswith("-0000-1000-8000-00805f9b34fb") else uuid


# ------------------------------------------------------------------ fake devices


class FakeChar:
    def __init__(self, uuid, props):
        self.uuid, self.properties = uuid, props


class FakeService:
    def __init__(self, uuid, chars):
        self.uuid, self.characteristics = uuid, chars


class FakeClient:
    """Simulated device. The PowerBlow model follows a working theory: pump runs
    for time*50 ms, vacuum holds, release vents through an orifice; it notifies
    0x1401 with [00] when a suction cycle finishes (as reported from the app)."""

    def __init__(self, kind: str):
        self.kind, self.is_connected, self.cb = kind, True, {}
        self.vac, self.valve_open_until, self.pump_until, self.level = 0.0, 0.0, 0.0, 0
        if kind == "powerblow":
            # Same tables as the real devices (read over BLE). The buttons are 0x1500, not 0x1501.
            self.services = [
                FakeService(full("180a"), [FakeChar(full(c), ["read"]) for c in ("2a29", "2a24", "2a25", "2a27", "2a26", "2a23")]),
                FakeService(full("180f"), [FakeChar(full("2a19"), ["read", "notify"])]),
                FakeService(full("1400"), [FakeChar(full("1401"), ["write", "notify"]), FakeChar(full("1402"), ["write", "notify"])]),
                FakeService(full("1500"), [FakeChar(full("1500"), ["notify"])]),
                FakeService(full("1600"), [FakeChar(full("1601"), ["write", "notify"]), FakeChar(full("1602"), ["read"])]),
                FakeService(full("1700"), [FakeChar(full("1702"), ["read", "write", "notify"]), FakeChar(full("1701"), ["write"])]),
                FakeService(full("1900"), [FakeChar(full("1901"), ["read"]), FakeChar(full("1902"), ["write"]),
                                           FakeChar(full("1903"), ["read", "notify"])]),
            ]
        else:
            self.services = [
                FakeService(full("1400"), [
                    *(FakeChar(full(c), ["write"]) for c in ("1501", "1502", "1701", "1802", "2a01")),
                    FakeChar(full("1702"), ["read", "write", "notify"]), FakeChar(full("1801"), ["write", "notify"]),
                    FakeChar(full("2a19"), ["read", "notify"]),
                    *(FakeChar(full(c), ["read"]) for c in ("2a24", "2a25", "2a26", "2a27", "2a29"))]),
            ]
        self.task = asyncio.create_task(self._sim()) if kind == "powerblow" else None

    async def _sim(self):
        t = time.monotonic()
        while self.is_connected:
            await asyncio.sleep(0.02)
            now = time.monotonic()
            dt, t = now - t, now
            if now < self.valve_open_until:
                self.vac = max(0.0, self.vac - 2.8 * (101.3 / 12) * (self.vac ** 0.5) * dt)
            elif now < self.pump_until:
                target = 15 + 45 * (self.level - 0x80) / 0x7F if self.level >= 0x80 else 5 * self.level / 0x80
                self.vac += (max(target, 0) - self.vac) * min(1.0, dt * 1.5)
            elif self.pump_until and now >= self.pump_until:
                self.pump_until = 0.0
                cb = self.cb.get(full("1401"))
                if cb:
                    cb(None, bytearray([0x00]))

    async def write_gatt_char(self, ch, data, response=True):
        await asyncio.sleep(0.015 if response else 0.005)
        u = ch.uuid if hasattr(ch, "uuid") else ch
        now = time.monotonic()
        if self.kind == "powerblow" and u == full("1401") and len(data) >= 2:
            if data[0] == 0:
                self.pump_until = 0.0  # pump off: vacuum holds
            else:
                self.level, self.pump_until = data[0], now + data[1] * 0.05
                self.valve_open_until = 0.0
        if self.kind == "powerblow" and u == full("1402") and len(data) >= 2:
            self.valve_open_until = now + (data[1] * 0.05 if data[0] else 0)

    async def read_gatt_char(self, ch):
        u = ch.uuid if hasattr(ch, "uuid") else ch
        return bytearray([87]) if u == full("2a19") else bytearray(b"FAKE-1.0")

    async def start_notify(self, ch, cb):
        self.cb[ch.uuid if hasattr(ch, "uuid") else ch] = cb

    async def stop_notify(self, ch):
        self.cb.pop(ch.uuid if hasattr(ch, "uuid") else ch, None)

    async def disconnect(self):
        self.is_connected = False


# ------------------------------------------------------------------ session


class Dev:
    def __init__(self, kind: str, name: str, client) -> None:
        self.kind, self.name, self.client = kind, name, client
        self.chars: dict[str, object] = {}
        self.gatt: list[dict] = []


class Session:
    """One page connection. Holds up to one PowerBlow and one PowerShot at a time,
    so the timeline can drive both directly. Ops may name the device ("dev":
    "powerblow"); without it, the device that has the characteristic is used,
    preferring the one connected last (the Test lab relies on this)."""

    def __init__(self, ws: web.WebSocketResponse, fake: bool):
        self.ws, self.fake = ws, fake
        self.t0 = time.monotonic()
        self.devs: dict[str, Dev] = {}
        self.current = ""
        self.allow_long = False
        self.epoch = 0           # goes up when a link is lost
        self.gone = False        # the page closed for good
        self.opening: dict[str, asyncio.Task] = {}
        self.fake_away_until = 0.0   # simulator: the dropped device answers again from then on
        self.sim_task: asyncio.Task | None = None
        self.token = ""          # the page's tab id, for re-attaching after a planned reload
        self.detached = False    # the page said it is about to reload: park the devices, don't release
        self.expire_task: asyncio.Task | None = None

    def ms(self) -> float:
        return round((time.monotonic() - self.t0) * 1000, 1)

    async def send(self, **msg) -> None:
        msg.setdefault("t", self.ms())
        pb = self.devs.get("powerblow")
        if self.fake and pb is not None:
            msg.setdefault("sim_vacuum_kpa", round(pb.client.vac, 1))
        # Reporting to the page must never interrupt device writes: when the page closes, the
        # release on disconnect still has to reach the device after the socket is gone.
        if not self.ws.closed:
            try:
                await self.ws.send_str(json.dumps(msg))
            except (ConnectionError, RuntimeError):
                pass

    async def scan(self, timeout: float) -> None:
        if self.fake:
            await self.send(ev="scan", devices=[{"name": "PowerBlow R1", "address": "fake-pb", "rssi": -50},
                                                {"name": "PowerShot", "address": "fake-ps", "rssi": -55}])
            return
        from bleak import BleakScanner

        found = await BleakScanner.discover(timeout=timeout, return_adv=True)
        out = []
        for d, adv in found.values():
            n = (adv.local_name or d.name or "").strip()
            if n.upper() in NAMES or "KIIROO" in n.upper():
                out.append({"name": n, "address": d.address, "rssi": adv.rssi})
        await self.send(ev="scan", devices=out)

    def _lost(self, kind: str, client) -> None:
        # The link dropped without us asking. The PowerBlow then keeps its vacuum, and neither its buttons
        # nor switching it off lets it out (checked on a real device), so reconnecting is the only release left.
        d = self.devs.get(kind)
        if d is None or d.client is not client:
            return      # a disconnect we asked for, or an older link
        del self.devs[kind]
        self.epoch += 1  # end any running write sequence: it must not go on pumping after the reconnect
        self.start_recovery(kind, d.name)

    def start_recovery(self, kind: str, name: str) -> None:
        if kind in RECOVERY:
            return      # already on it (the link dropped again during the release)
        RECOVERY[kind] = (self, asyncio.create_task(self._recover(kind, name)))

    async def _recover(self, kind: str, name: str) -> None:
        """Reconnect after a lost link and send a full release (or motors off). Goes on when the page closes."""
        print(f"link lost: {name}; reconnecting for up to {RECOVER_SECONDS // 60} min", flush=True)
        await self.send(ev="disconnected", kind=kind, lost=True, msg=f"{name}: Bluetooth link lost, reconnecting to release it")
        start, last = time.monotonic(), ""
        try:
            while time.monotonic() - start < RECOVER_SECONDS:
                try:
                    if await self._open(kind, name, 8):
                        del RECOVERY[kind]     # from here on, another lost link starts a new recovery
                        took = round(time.monotonic() - start, 1)
                        print(f"{name}: reconnected after {took} s and released", flush=True)
                        await self._announce(kind, recovered=True, after_s=took)
                        if self.gone:      # nobody is using this session any more: don't keep the device
                            await self.disconnect(kind)
                        return
                    err = "not found yet"
                except Exception as e:     # Bluetooth switched off, connection refused, ...
                    err = f"{type(e).__name__}: {e}"
                if err != last:
                    last = err
                    await self.send(ev="recovering", kind=kind, msg=f"{name}: {err}; still trying")
                await asyncio.sleep(1)
            print(f"{name}: gave up reconnecting", flush=True)
            await self.send(ev="recover_failed", kind=kind, msg=f"{name}: gave up reconnecting. If it still holds suction, break the seal by hand")
        finally:
            if RECOVERY.get(kind, (None, None))[1] is asyncio.current_task():
                del RECOVERY[kind]

    async def _find(self, name: str, timeout: float):
        if self.fake:
            await asyncio.sleep(0.05)
            return name if time.monotonic() >= self.fake_away_until else None
        from bleak import BleakScanner

        want = name.strip().upper()
        # Returns as soon as the device advertises, instead of scanning for the whole timeout.
        return await BleakScanner.find_device_by_filter(
            lambda dev, adv: (adv.local_name or dev.name or "").strip().upper() == want, timeout=timeout)

    async def _open(self, kind: str, name: str, timeout: float) -> bool:
        """Find, connect and put the device in a safe state. False if it isn't advertising.

        Every new link starts with a full release / motors off: the device may still hold suction from a
        dropped link, a crashed bridge or another app, and it can't be released any other way."""
        found = await self._find(name, timeout)
        if found is None:
            return False
        if self.fake:
            client = FakeClient(kind)
        else:
            from bleak import BleakClient

            client = BleakClient(found, disconnected_callback=lambda c, k=kind: self._lost(k, c))
        try:
            if not self.fake:
                await client.connect()
            dev = Dev(kind, name, client)
            for s in client.services:
                for ch in s.characteristics:
                    dev.chars.setdefault(short(ch.uuid), ch)
                    dev.gatt.append({"service": short(s.uuid), "char": short(ch.uuid), "props": list(ch.properties)})
            self.devs[kind] = dev
            if kind == "powerblow":
                off = await self.write("1401", PUMP_OFF, True, "pump off (on connect)", kind)
                ok = await self.write("1402", bytes([0xFF, 0xFF]), True, "full release (on connect)", kind) and off
            else:
                ok = await self.write("1801", bytes([1, 0, 0, 0, 0, 0]), True, "motors off (on connect)", kind)
            if not ok:
                raise ConnectionError("connected, but the release did not go through")
        except BaseException:
            self.devs.pop(kind, None)
            try:
                await asyncio.wait_for(client.disconnect(), 5)
            except Exception:
                pass
            raise
        self.current = kind
        return True

    async def _announce(self, kind: str, **extra) -> None:
        d = self.devs.get(kind)
        if d is None:
            return
        await self.send(ev="connected", kind=kind, name=d.name, gatt=d.gatt, fake=self.fake, **extra)
        if self.fake and kind == "powerblow" and self.sim_task is None:
            self.sim_task = asyncio.create_task(self._sim_status())

    async def connect(self, name: str, allow_long: bool, timeout: float) -> None:
        self.allow_long = allow_long
        kind = NAMES.get(name.strip().upper(), "")
        if not kind:
            await self.send(ev="error", msg=f"unknown device name {name!r}")
            return
        owner, task = RECOVERY.get(kind, (None, None))
        if owner is self:
            await self.send(ev="recovering", kind=kind, msg=f"{name}: already reconnecting")
            return
        if task is not None:      # left over from a closed page: this page takes the device over
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        await self.disconnect(kind)
        if not await self._open(kind, name, timeout):
            await self.send(ev="error", kind=kind, msg=f"{name} not found (on? not connected to Intiface or an app?)")
            return
        await self._announce(kind)

    def start_connect(self, name: str, allow_long: bool, timeout: float) -> None:
        # In the background: searching for a device that is off takes seconds, and Esc must get through meanwhile.
        key = name.strip().upper()
        if key in self.opening:
            return

        async def run() -> None:
            try:
                await self.connect(name, allow_long, timeout)
            except Exception as e:
                await self.send(ev="error", kind=NAMES.get(key, ""), msg=f"{name}: {type(e).__name__}: {e}")
            finally:
                self.opening.pop(key, None)

        self.opening[key] = asyncio.create_task(run())

    async def end(self) -> None:
        """The page is gone for good: release and disconnect. A lost device's reconnect goes on without it."""
        self.gone = True
        for t in list(self.opening.values()):
            t.cancel()
        await asyncio.gather(*list(self.opening.values()), return_exceptions=True)
        await self.disconnect()

    async def _sim_status(self) -> None:
        # Simulator only: stream the modelled vacuum so the page can show and auto-rate it.
        while "powerblow" in self.devs and not self.ws.closed:
            await self.send(ev="sim")
            await asyncio.sleep(0.25)
        self.sim_task = None

    def _pick(self, char: str, dev: str | None) -> Dev | None:
        if dev:
            return self.devs.get(dev)
        have = [d for d in self.devs.values() if char in d.chars]
        for d in have:
            if d.kind == self.current:
                return d
        return have[0] if have else None

    def _check(self, d: Dev, char: str, data: bytes) -> str | None:
        if d.kind == "powerblow" and char == "1401" and len(data) >= 2 and data[0] > 0 and data[1] > MAX_TICKS and not self.allow_long:
            return f"suction time byte {data[1]} > {MAX_TICKS} (4 s) refused; enable 'allow long'"
        return None

    async def write(self, char: str, data: bytes, response: bool, note: str = "", dev: str | None = None) -> bool:
        char = short(full(char))
        d = self._pick(char, dev)
        if d is None:
            await self.send(ev="error", char=char, hex=data.hex(" "), dev=dev,
                            msg=f"no connected device has {char}" if not dev else f"{dev} not connected")
            return False
        refusal = self._check(d, char, data)
        if refusal:
            await self.send(ev="refused", char=char, hex=data.hex(" "), dev=d.kind, msg=refusal)
            return False
        ch = d.chars.get(char)
        if ch is None:
            await self.send(ev="error", char=char, hex=data.hex(" "), dev=d.kind, msg="characteristic not found on this device")
            return False
        t_req = self.ms()
        try:
            await d.client.write_gatt_char(ch, data, response=response)
            await self.send(ev="write", char=char, hex=data.hex(" "), response=response, t=t_req, dev=d.kind,
                            done_ms=round(self.ms() - t_req, 1), note=note)
            return True
        except Exception as e:
            await self.send(ev="error", char=char, hex=data.hex(" "), response=response, dev=d.kind,
                            msg=f"{type(e).__name__}: {e}", note=note)
            return False

    async def read(self, char: str, dev: str | None = None) -> None:
        char = short(full(char))
        d = self._pick(char, dev)
        if d is None or char not in d.chars:
            await self.send(ev="error", char=char, msg="characteristic not found on a connected device")
            return
        try:
            v = bytes(await d.client.read_gatt_char(d.chars[char]))
            await self.send(ev="read", char=char, dev=d.kind, hex=v.hex(" "), value=list(v))
        except Exception as e:
            await self.send(ev="error", char=char, dev=d.kind, msg=f"read {type(e).__name__}: {e}")

    async def notify(self, char: str, on: bool, dev: str | None = None) -> None:
        char = short(full(char))
        d = self._pick(char, dev)
        if d is None or char not in d.chars:
            await self.send(ev="error", char=char, msg="characteristic not found on a connected device")
            return
        try:
            if on:
                await d.client.start_notify(d.chars[char], lambda _c, data, c=char, k=d.kind: asyncio.ensure_future(
                    self.send(ev="notify", char=c, dev=k, hex=bytes(data).hex(" "))))
            else:
                await d.client.stop_notify(d.chars[char])
            await self.send(ev="subscribed" if on else "unsubscribed", char=char, dev=d.kind)
        except Exception as e:
            await self.send(ev="error", char=char, dev=d.kind, msg=f"notify {type(e).__name__}: {e}")

    async def seq(self, steps: list[dict], seq_id: str) -> None:
        """Run writes with exact host-side delays, so timing doesn't depend on the browser."""
        epoch = self.epoch
        for st in steps:
            if self.epoch != epoch:
                await self.send(ev="info", msg="sequence stopped (release or lost link)")
                break
            if "write" in st:
                await self.write(st["write"], bytes.fromhex(st["hex"]), st.get("response", True), st.get("note", ""), st.get("dev"))
            if st.get("wait_ms"):
                await asyncio.sleep(st["wait_ms"] / 1000)
        await self.send(ev="seq_done", id=seq_id)

    async def release(self, why: str) -> None:
        for d in list(self.devs.values()):
            if not d.client.is_connected:
                continue
            if d.kind == "powerblow":
                await self.write("1401", PUMP_OFF, True, f"pump off ({why})", "powerblow")
                await self.write("1402", bytes([0xFF, 0xFF]), True, f"full release ({why})", "powerblow")
            if d.kind == "powershot":
                await self.write("1801", bytes([1, 0, 0, 0, 0, 0]), True, f"motors off ({why})", "powershot")

    async def disconnect(self, kind: str | None = None) -> None:
        for k in [kind] if kind else list(self.devs):
            d = self.devs.get(k)
            if d is None:
                continue
            try:
                if d.client.is_connected:
                    if k == "powerblow":
                        await self.write("1401", PUMP_OFF, True, "pump off (disconnect)", k)
                        await self.write("1402", bytes([0xFF, 0xFF]), True, "full release (disconnect)", k)
                    else:
                        await self.write("1801", bytes([1, 0, 0, 0, 0, 0]), True, "motors off (disconnect)", k)
                self.devs.pop(k, None)     # first, so the disconnect callback doesn't take it for a lost link
                await d.client.disconnect()
            except Exception:
                pass
            self.devs.pop(k, None)
        if "powerblow" not in self.devs and self.sim_task is not None:
            self.sim_task.cancel()
            self.sim_task = None


async def ws_handler(request: web.Request) -> web.WebSocketResponse:
    ws = web.WebSocketResponse(heartbeat=5)
    await ws.prepare(request)
    s = Session(ws, request.app["fake"])
    request.app["sessions"].add(s)
    await s.send(ev="hello", fake=s.fake, version=ui_version())
    try:
        async for msg in ws:
            if msg.type != WSMsgType.TEXT:
                continue
            try:
                m = json.loads(msg.data)
                op, dev = m.get("op"), m.get("dev")
                if op == "scan":
                    await s.scan(m.get("timeout", 6))
                elif op == "connect":
                    s.start_connect(m["name"], bool(m.get("allow_long")), m.get("timeout", 8))
                elif op == "disconnect":
                    for k, (owner, task) in list(RECOVERY.items()):
                        if owner is s and dev in (None, k):
                            task.cancel()
                    await s.disconnect(dev)
                    await s.send(ev="disconnected", kind=dev or "", msg="by request")
                elif op == "write":
                    await s.write(m["char"], bytes.fromhex(m["hex"]), bool(m.get("response", True)), m.get("note", ""), dev)
                elif op == "read":
                    await s.read(m["char"], dev)
                elif op == "notify":
                    await s.notify(m["char"], bool(m.get("on", True)), dev)
                elif op == "seq":
                    asyncio.ensure_future(s.seq(m["steps"], m.get("id", "")))
                elif op == "release":
                    s.epoch += 1     # Esc also ends a running write sequence, or its next step could pump again
                    await s.release("page")
                elif op == "attach":
                    # First message from every page: if this tab parked devices for a reload, take them back.
                    tok = str(m.get("token") or "")
                    old = request.app["parked"].pop(tok, None) if tok else None
                    if old is not None:
                        if old.expire_task is not None:
                            old.expire_task.cancel()
                            old.expire_task = None
                        request.app["sessions"].discard(s)
                        s = old
                        s.ws, s.detached = ws, False
                        request.app["sessions"].add(s)
                        if s.fake and "powerblow" in s.devs and s.sim_task is None:
                            s.sim_task = asyncio.create_task(s._sim_status())
                    s.token = tok
                    await s.send(ev="attached", reattached=old is not None,
                                 devices=[{"kind": d.kind, "name": d.name, "gatt": d.gatt, "fake": s.fake} for d in s.devs.values()],
                                 recovering=[k for k, (owner, _t) in RECOVERY.items() if owner is s])
                elif op == "sim_button":
                    # Simulator only: pretend a PowerBlow button sent this notification on 0x1500.
                    d = s.devs.get("powerblow")
                    cb = d.client.cb.get(full("1500")) if s.fake and d is not None else None
                    if cb is None:
                        await s.send(ev="error", msg="sim_button needs the simulated PowerBlow, subscribed to 1500")
                    else:
                        cb(None, bytearray.fromhex(m["hex"]))
                elif op == "sim_drop":
                    # Simulator only: drop the link to a device, which stays away for "away" seconds.
                    d = s.devs.get(dev) if s.fake else None
                    if d is not None:
                        s.fake_away_until = time.monotonic() + m.get("away", 2)
                        d.client.is_connected = False
                        s._lost(dev, d.client)
                elif op == "detach":
                    s.detached = True
                elif op == "allow_long":
                    s.allow_long = bool(m.get("on"))
                    await s.send(ev="info", msg=f"allow_long={s.allow_long}")
                else:
                    await s.send(ev="error", msg=f"unknown op {op!r}")
            except Exception as e:  # keep the socket alive; report the problem to the page
                await s.send(ev="error", msg=f"{type(e).__name__}: {e}")
    finally:
        request.app["sessions"].discard(s)
        if s.detached and s.token and (s.devs or any(owner is s for owner, _t in RECOVERY.values())):
            park(request.app, s)
        else:
            await s.end()
    return ws


def park(app: web.Application, s: Session) -> None:
    app["parked"][s.token] = s
    print(f"reload: holding {', '.join(s.devs)} for up to {PARK_SECONDS} s", flush=True)

    async def expire() -> None:
        await asyncio.sleep(PARK_SECONDS)
        if app["parked"].get(s.token) is s:
            del app["parked"][s.token]
            await s.end()
            print("reload: page didn't come back; released and disconnected", flush=True)

    s.expire_task = asyncio.create_task(expire())


def ui_version() -> str:
    """Newest modification time of the page's files, in ms (hex): changes whenever one is saved."""
    files = [HERE / "index.html", *(HERE / "js").glob("*.js")]
    return format(max(f.stat().st_mtime_ns for f in files) // 1_000_000, "x")


async def watch_ui(app: web.Application) -> None:
    # Tell open pages when the UI files change, so they can reload themselves when idle.
    last = ui_version()
    while True:
        await asyncio.sleep(0.5)
        try:
            v = ui_version()
            if v == last:
                continue
            await asyncio.sleep(0.7)   # let a burst of saves finish
            last = v = ui_version()
        except OSError:
            continue
        for sess in list(app["sessions"]):
            await sess.send(ev="update", version=v)


async def start_watch(app: web.Application) -> None:
    app["watch"] = asyncio.create_task(watch_ui(app))


async def stop_watch(app: web.Application) -> None:
    app["watch"].cancel()


async def release_on_shutdown(app: web.Application) -> None:
    # Runs on Ctrl-C before aiohttp cancels the open page connections, so every device this
    # bridge holds gets pump off, a full release and motors off while the writes can still finish.
    for kind, (_owner, task) in list(RECOVERY.items()):
        task.cancel()
        print(f"shutdown: WARNING, {kind} lost its link and was NOT released"
              + (": it may still hold suction, break the seal by hand" if kind == "powerblow" else ""), flush=True)
    for s in [*app["parked"].values(), *app["sessions"]]:
        if s.expire_task is not None:
            s.expire_task.cancel()
        held = ", ".join(s.devs) or "nothing"
        try:
            await asyncio.wait_for(s.end(), timeout=5)
            print(f"shutdown: released and disconnected {held}", flush=True)
        except Exception as e:
            print(f"shutdown: release of {held} failed: {type(e).__name__}: {e}", flush=True)
        await s.ws.close(code=WSCloseCode.GOING_AWAY, message=b"bridge stopping")


async def index(_request: web.Request) -> web.Response:
    # Tag each script with its modification time, so a browser that cached an older copy
    # (before no-store was sent) still fetches the new one.
    html = (HERE / "index.html").read_text().replace("<head>", f'<head>\n<meta name="kiiroo-version" content="{ui_version()}">', 1)
    for f in sorted((HERE / "js").glob("*.js")):
        html = html.replace(f'src="js/{f.name}"', f'src="js/{f.name}?v={int(f.stat().st_mtime)}"')
    return web.Response(text=html, content_type="text/html")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--fake", action="store_true", help="simulate both devices; no Bluetooth")
    ap.add_argument("--port", type=int, default=8765)
    args = ap.parse_args()
    app = web.Application()

    async def no_cache(_request: web.Request, response: web.StreamResponse) -> None:
        # The UI changes often; without this a browser may reuse an old copy of a script after a reload.
        response.headers["Cache-Control"] = "no-store"

    app.on_response_prepare.append(no_cache)
    app["fake"] = args.fake
    app["sessions"] = set()
    app["parked"] = {}
    app.on_startup.append(start_watch)
    app.on_cleanup.append(stop_watch)
    app.on_shutdown.append(release_on_shutdown)
    app.router.add_get("/ws", ws_handler)
    app.router.add_get("/", index)
    app.router.add_static("/vendor/", HERE / "vendor")
    app.router.add_static("/js/", HERE / "js")
    print(f"Kiiroo UI on http://127.0.0.1:{args.port}/  ({'SIMULATED devices' if args.fake else 'real BLE'})")
    web.run_app(app, host="127.0.0.1", port=args.port, print=None)


if __name__ == "__main__":
    main()
