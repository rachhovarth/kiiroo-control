# Fake websocket devices for Intiface Engine's device websocket server: log every byte the engine writes.
# Each device reconnects every 2 s until the engine accepts it (the engine only takes devices while it
# scans), so this can start before the page presses Scan.
import asyncio, json, sys, time
import websockets
T0 = time.monotonic()
async def dev(identifier, address, logf):
    while True:
        try:
            async with websockets.connect("ws://127.0.0.1:54817") as ws:
                await ws.send(json.dumps({"identifier": identifier, "address": address, "version": 1}))
                print(f"{identifier} connected", flush=True)
                async for msg in ws:
                    b = msg if isinstance(msg, bytes) else msg.encode()
                    line = f"{(time.monotonic()-T0)*1000:9.1f} {identifier} <- {b.hex(' ')}"
                    print(line, flush=True); logf.write(line + "\n"); logf.flush()
        except (OSError, websockets.exceptions.WebSocketException):
            pass
        await asyncio.sleep(2)
async def main():
    with open(sys.argv[1], "a") as logf:
        await asyncio.gather(dev("powerblow-sim", "sim-pb-1", logf), dev("powershot-sim", "sim-ps-1", logf))
asyncio.run(main())
