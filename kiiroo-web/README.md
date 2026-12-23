# Kiiroo Control, single-file version

`kiiroo-control.html` is the whole control UI in one file. Open it in Chrome, or in Brave with `brave://flags/#brave-web-bluetooth-api` on. No bridge, no server, no installation, and it can't send anything to the internet (its Content-Security-Policy only allows a local Intiface).

- **Build:** `python3 build.py`. It reads `../kiiroo-ui` and never writes to it. Run it again after changing the UI.
- **Try it without devices:** add `?sim=1` to the address.
- **Connecting:** the browser shows a chooser with one device per click, so press Connect devices twice for both. The page then remembers them until it is closed or reloaded.
- **`webble.js`** stands in for `bridge.py`; **`sim.js`** is the pretend Bluetooth for `?sim=1`.
- **Separate settings:** this page has its own saved timeline and settings. Move a timeline across with File > Save and Open.

**Weaker than the normal app in one way:** `bridge.py` releases the PowerBlow when the page closes or crashes. Here nothing is left running to do that. The page asks before closing while there is suction, and tries a last release as it closes, but a crash, a forced quit or a flat laptop can leave the suction on. Then break the seal by hand, or open the page and connect again: every new connection starts with a full release.

Not tested on the real devices yet.
