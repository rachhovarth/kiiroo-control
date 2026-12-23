# Kiiroo control (unofficial)

A local web app for driving a Kiiroo PowerBlow and PowerShot from a computer, over Bluetooth.

## Read this first: safety, and use at your own risk

- **Use it entirely at your own risk.** It is provided as is, with no warranty of any kind. The author accepts no liability for injury, damage to you, anyone else or your devices, or any other loss.
- It is unofficial: not made, checked or endorsed by Kiiroo or FeelTechnology. Using it may affect your warranty.
- **Vacuum on the penis can bruise, blister or injure.** Start low, keep sessions short, keep a hand free, and stop if anything hurts, goes numb or changes colour. Do not use it if you are asleep, drunk or otherwise unable to react, or if you have a medical condition or take medicine that makes bruising or bleeding more likely.
- **If the Bluetooth link drops, the PowerBlow keeps its suction.** Neither its buttons nor switching it off releases it. Be ready to **break the seal by hand**.
- By default automatic suction is limited to **5 seconds, then released, with a 2 second rest**. **Pumping by hand (the device's up button, Pump, Hold to pump) is not limited**: the 5 seconds count from when you let go.
- The limit runs in software on your computer. It can fail (crash, frozen or closed page, flat battery, lost link, bug), so never rely on it.
- The Test lab experiments and the raw GATT console **ignore the limit**.
- Adults only.

## Screenshot

The timeline with the "Slow build, staged let-down" preset, running on simulated devices.

![Timeline with suction and vibration lanes and a preset loaded](docs/timeline.png)

## What is here

- `kiiroo-ui/`: the app, with a small Python bridge for Bluetooth. Start with [its README](kiiroo-ui/README.md).
- `kiiroo-web/`: the same app as one HTML file using the browser's own Bluetooth. See [its README](kiiroo-web/README.md).

## Quick start

Needs [uv](https://docs.astral.sh/uv/).

```
kiiroo-ui/kiiroo --sim   # try it with simulated devices
kiiroo-ui/kiiroo         # real devices
```

Or build the single file and open it in a browser with Web Bluetooth:

```
python3 kiiroo-web/build.py
```

The optional `--intiface` output needs an Intiface Engine built with PowerBlow support, from [buttplug PR #1020](https://github.com/buttplugio/buttplug/pull/1020). Point `INTIFACE_ENGINE` at the binary.

## Licence

[MIT](LICENSE).

## Third-party code

`kiiroo-ui/vendor/buttplug-5.0.2.js` is the browser build of the `buttplug` package, under its [BSD 3-Clause licence](kiiroo-ui/vendor/LICENSE-buttplug.txt).
