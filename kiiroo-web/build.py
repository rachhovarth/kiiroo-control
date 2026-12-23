#!/usr/bin/env python3
"""Build kiiroo-control.html: the whole control UI in one file, using the browser's own Bluetooth.

Reads ../kiiroo-ui and never writes to it. Every text replacement must match exactly once, so the build stops
rather than quietly leaving something out when the UI changes. Run it again after changing the UI.
"""
import re
from pathlib import Path

HERE = Path(__file__).resolve().parent
UI = HERE.parent / "kiiroo-ui"
# Nothing is loaded from or sent to the internet; the only connection allowed is a local Intiface.
CSP = ("default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src blob: mediastream:; "
       "worker-src blob:; connect-src ws://127.0.0.1:* ws://localhost:*")


def swap(s: str, old: str, new: str) -> str:
    assert s.count(old) == 1, f"expected once, found {s.count(old)}: {old[:80]}"
    return s.replace(old, new)


def script(p: Path) -> str:
    return "<script>\n" + p.read_text().replace("</script", "<\\/script") + "\n</script>"


def main() -> None:
    html = (UI / "index.html").read_text()
    html = swap(html, "new WebSocket(`ws://${location.host}/ws`)", "new WebBridge()")
    html = swap(html, "bridge not connected (start bridge.py)", "Bluetooth is not ready yet")
    html = swap(html, "With Direct output the bridge reconnects and releases it by itself; if that takes too long, break the seal by hand.",
                "This page reconnects and releases it by itself, but only while it stays open; if that takes too long, break the seal by hand. "
                "<b>Closing this tab while it holds suction can leave it stuck on:</b> press Esc first.")
    html = swap(html, "Test lab talks to the devices directly through <code>bridge.py</code> (raw GATT writes).", "Test lab talks to the devices directly through the browser (raw GATT writes).")
    html, n = re.subn(r"through bridge\.py", "through the browser's Bluetooth", html)
    assert n == 1, n
    html = swap(html, "<head>", f'<head>\n<meta http-equiv="Content-Security-Policy" content="{CSP}">')
    for tag in re.findall(r'<script src="([^"]+)"></script>', html):
        body = script(UI / tag)
        if tag == "js/drive.js":
            body = script(HERE / "webble.js") + "\n" + script(HERE / "sim.js") + "\n" + body.replace("Direct BLE (bridge.py)", "Direct (browser Bluetooth)")
        html = swap(html, f'<script src="{tag}"></script>', body)
    left = re.findall(r'(?:src|href)="(?!#)[^"]*"', html)
    assert not left, f"still loads other files: {left}"
    out = HERE / "kiiroo-control.html"
    out.write_text(html)
    print(f"{out} ({len(html) // 1024} KB)")


if __name__ == "__main__":
    main()
