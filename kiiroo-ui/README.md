# Kiiroo Control UI (PowerBlow + PowerShot)

Private, local only. Everything listens on 127.0.0.1 except the simulator's device port (see below).

## Start

```
./kiiroo              # Direct BLE: the bridge talks to both devices itself (default, full control)
./kiiroo --intiface   # also start the PR #1020 engine and use Buttplug as the output
./kiiroo --sim        # simulated devices, no Bluetooth (add --intiface to go through the engine)
```

It opens http://127.0.0.1:8765/ in your browser and connects the devices. Ctrl-C stops everything; the bridge releases the PowerBlow and stops the PowerShot first. Quit Intiface Central and the Kiiroo app before a Direct run: each device talks to one thing at a time.

## Tabs

- **Timeline:** drag clips from the palette onto the Suction and Vibration lanes. Drag a clip to move it, drag its edges to trim it, drag it off the timeline to delete it, click it to tune it in the inspector (sliders plus a preview of the resulting waveform). Space plays and pauses, Delete removes, ⌘D duplicates, ⌘Z undoes, ←/→ nudge. The loop ends where the last clip ends: a Nothing clip adds space. Presets; the File menu has open, save, recent versions, funscript import and clear. The timeline saves itself in the browser, and "Recent…" keeps a version a minute (last 30), because every tab on the page shares one saved timeline. Random vibration clips have "Never repeats": new levels every time, on every loop. The Wild card preset has its own "Never repeats" in the inspector: a new order, lengths and pauses on every loop, until a clip is edited.
- **Follow motion clips** have their own "Choose window to track…" button, a live picture to draw the detection box on, and a chart of how the motion signal maps to suction or vibration.
- **Motion:** share a window or tab and drag a box around the motion. The signal can drive suction and vibration live, through "Follow motion" clips, or be recorded into a Curve clip.
- **Devices:** one card per device with its manual control and settings (auto-release, vibration range), then the connection. Blue marks suction, green vibration, as on the timeline; (i) marks explain a setting on hover. With Direct output: PowerBlow pump (level and time, or hold to pump), hold, release, vent bursts, shut valve, LED ring colour (turned off after 5 minutes with no PowerBlow command or button press and no suction, and back on with the next one), battery, firmware and the PowerBlow's buttons (their messages are built in; holding up pumps at 50% with a red LED and down lets out a 50 ms puff every 0.4 s until let go, with a green LED; all adjustable); PowerShot motors (linked or separate) and battery. With Intiface output: the Buttplug device cards.
- **Test lab:** the 16 bench experiments, with when each was last run, and the raw GATT console (folded at the bottom).
- **Log & results:** every write, plus experiment results (CSV/JSON export).

**Output** (Devices tab, Connection) picks Direct BLE or Intiface for the Timeline and Motion tabs. Intiface can only pump or fully release the PowerBlow, so Hold and Staged release clips are marked ⚠ there.

## Live updates

`bridge.py` watches `index.html` and `js/*.js`. When one changes, open pages reload themselves, but only when nothing is running: not while the timeline, motion tracking, an experiment, suction or vibration is active. Until then a banner says what it's waiting for ("Reload now" stops everything and reloads). The reload keeps the tab, the selected clip, scroll, undo history and this tab's settings. In Direct mode the bridge keeps the devices connected across it (up to 5 s) instead of releasing them. A manual ⌘R or closing the tab still releases everything. Changes to `bridge.py` itself need a restart of `kiiroo`.

## Safety

- **Live suction and motor output shows on every tab:** as segmented meters in the lane headings on the Timeline (the peak lingers for 0.9 s), and as bars in the top bar elsewhere. It is an estimate from the commands sent. Vibration started with the PowerShot's own button is invisible to the page.
- **Suction reminder:** after 60 s under suction (possible with no time limit, a long one, or auto-release off), a red bar with "Release now" appears, and the tab title shows the time.
- **The timeline warns** when a loop holds suction longer than the time limit, or never releases with no limit.
- **Slider boxes** take a typed value on Enter or when you leave them. The motor boxes only take Enter or the arrows: leaving the box or Esc drops what was typed, so a click elsewhere can't start a motor.
- **Number boxes** for auto-release and the motor start levels take effect on Enter or when you leave them; an empty box keeps the last value.
- **Errors** pop up at the bottom right as well as in the log.
- **The PowerBlow's power button** (short press, Direct output, while connected) does the same as Esc, even with the button mapping switched off.
- **Esc, or the red button,** stops everything: timeline, live motion drive, Buttplug stop-all and a raw full release through the bridge.
- **Defaults:** suction is capped at 80% (Kiiroo's app default), and suction auto-releases after 5 s with a 2 s rest (Tri_Player's rule). The caps (Max suction, Max vibration) are the white lines on the Timeline's meters: drag them, or use the arrow keys. Other tabs show them as sliders in the top bar. Lowering Max vibration acts on running motors at once; lowering Max suction applies from the next pump command (within 0.45 s on the timeline). **Maximum suction time** (on/off, 1-120 s) counts time under suction and stops the pump when it is reached; no pumping is allowed again until a release. **Auto-release** (on/off, then a 0-30 s rest) decides whether the limit also lets the suction go. Through Intiface the limit always releases. **Pumping by hand is never limited or refused** (the device's up button, Pump, Hold to pump), not even during the rest: the limit counts from when you let go. Max suction still caps the strength. To change them, click the label in the suction heading (or the top bar), or use the Devices tab. The label shows the countdown, or a yellow "no time limit". The times are remembered between sessions; on/off is not, so a new session starts with both on.
- **Direct pumps run in short slices** (700 ms) that end with the clip, so the pump stops by itself if the page or bridge dies.
- **The UI must stay open.** Timers run in a Web Worker and motion frames come from `MediaStreamTrackProcessor`, so a hidden tab keeps running. If the page closes or the bridge stops, the bridge releases what it holds.
- **Motion lets go:** with no motion for 1.5 s (adjustable) or a frozen source, the signal drops to 0, which releases.
- **A dropped Bluetooth link leaves the suction on.** Neither the PowerBlow's buttons nor switching it off releases it. With Direct output the page stops everything, and the bridge keeps reconnecting for 30 minutes and sends a full release as soon as it gets through, even with the page closed (not after Ctrl-C). Nothing restarts by itself. If it can't get through, break the seal by hand. Every new Direct connection also starts with a full release.

## Where the "More unusual" presets come from

From web searches (search extracts, not every page read in full). The numbers are starting points; none has been tried on the real devices. All stay under the default 5 s auto-release and at or below 80% suction.

- **Sets of nine:** the 9+1, 8+2 ... 1+9 stroke ladder: yinovacenter.com/blog/a-simple-sexercise-that-couples-love
- **Stop-start edging:** Autoblow AI "Intense Edge" 8 s on / 3 s off and "Fast Edge" 20 s / 5 s: 69desirs.com, joynights.org (other reviews give 3/2 and 15/2)
- **Three false finishes, Plateau and spikes:** slow build with an instant drop, and 60% for 20 s with 3 s spikes: pleasurevibereviews.com/blog/lovense-app-guide
- **Flutter, then gulp:** "Mode 5" of a 6-mode electric pump: topsexmachines.com (item 452). The page's 0.1 s release after the long suck is 1.5 s here.
- **Travelling buzz:** apparent tactile motion, gap = 0.32 x duration + 47 ms: vlevesque.com/papers/Kasaei-HAPTICS22.pdf. Measured on skin with small actuators, not through a sleeve.
- **Wild card:** the off/tease/medium/high randomiser in reddit.com/r/BdsmDIY/comments/18avfv2
- **Slow breath, Three against four:** original, not from a source.

## Files

- `index.html`, `js/drive.js` (outputs and safety), `js/timeline.js`, `js/motion.js`, `js/direct.js` (Devices tab, Direct), `js/buttons.js` (PowerBlow buttons), `js/live.js` (live updates): the UI.
- `vendor/buttplug-5.0.2.js`: the browser build of the official `buttplug` npm 5.0.2 package, vendored so nothing loads from the internet. sha256 `e3a7478a…348cff4f`.
- `bridge.py`: serves the UI and talks to the devices over Bluetooth (bleak), one PowerBlow and one PowerShot at a time. `--fake` simulates both.
- `kiiroo`: the launcher (run it from this folder). Logs go to `logs/<time>/`.
- `sim/`: engine user config and fake websocket devices for the Intiface simulator.
- `INTIFACE_ENGINE` (default `../bin/intiface-engine-powerblow`, not included): Intiface Engine built from the `buttplug` PR #1020 branch (head `69d58f92`), the only engine that knows the PowerBlow.

## Simulator notes

The engine's device websocket server (`--sim --intiface`) listens on all interfaces (`*:54817`), so only use that mode on a trusted network. Writes through it take about 1 s each, because the engine waits up to 1 s for a write acknowledgement that the fake devices never send; the UI drops stale values meanwhile. Real Bluetooth acknowledges in milliseconds.

## Vibration percentages

Every vibration control (timeline, sliders, motion, both outputs) uses percent of the range where the motors really turn. 0 is off, and 1-100% is spread from each motor's start level to 100: motor 1 from 25, motor 2 from 35, as measured in Test lab PS-1. So 4% sends 28 and 38. Change the start levels, or turn the scaling off, on the Devices tab. The raw write box and the PS experiments in the Test lab are not scaled.
