#!/usr/bin/env python3
"""Pretends to be the iPhone so you can test host.py without a phone.

    python tools/fake_phone.py ROOMCODE --signal ws://127.0.0.1:8787 --seconds 6
"""
import argparse
import asyncio
import json
import math
import time

import websockets
from aiortc import RTCPeerConnection, RTCSessionDescription


async def main(a):
    pc = RTCPeerConnection()
    stats = {"frames": 0, "size": None, "echo": [], "channel": None}
    done = asyncio.Event()

    @pc.on("track")
    def on_track(track):
        async def pump():
            try:
                while True:
                    f = await track.recv()
                    stats["frames"] += 1
                    stats["size"] = (f.width, f.height)
            except Exception:
                pass
        asyncio.ensure_future(pump())

    @pc.on("datachannel")
    def on_channel(ch):
        stats["channel"] = ch

        @ch.on("message")
        def on_msg(m):
            if isinstance(m, str) and m.startswith("T,"):
                stats["echo"].append((time.perf_counter() * 1000) - float(m[2:]))

    async with websockets.connect(f"{a.signal}/?room={a.room}") as ws:
        await ws.send(json.dumps({"type": "hello", "role": "phone"}))

        async def signaling():
            async for raw in ws:
                m = json.loads(raw)
                if m["type"] == "hello":
                    await ws.send(json.dumps({"type": "hello", "role": "phone"}))
                elif m["type"] == "offer":
                    await pc.setRemoteDescription(RTCSessionDescription(sdp=m["sdp"], type="offer"))
                    await pc.setLocalDescription(await pc.createAnswer())
                    await ws.send(json.dumps({"type": "answer", "sdp": pc.localDescription.sdp}))

        sig = asyncio.ensure_future(signaling())
        t0 = time.time()
        sent = 0
        while time.time() - t0 < a.seconds:
            await asyncio.sleep(1 / 60)
            ch = stats["channel"]
            if ch and ch.readyState == "open":
                t = time.time() - t0
                alpha = (t * 30) % 360            # slow spin about the vertical axis
                ch.send(f"P,{alpha:.3f},90.000,0.000,90,{time.perf_counter()*1000:.1f}")
                sent += 1
                if sent == 60:
                    ch.send("R")                  # recenter once
                if sent % 30 == 0:
                    ch.send(f"T,{time.perf_counter()*1000:.1f}")
        sig.cancel()
    await pc.close()
    e = stats["echo"]
    print(f"connection: {pc.connectionState}")
    print(f"video frames received: {stats['frames']} size={stats['size']}")
    print(f"pose packets sent: {sent}")
    print(f"channel echoes: {len(e)}" + (f", avg {sum(e)/len(e):.1f} ms" if e else ""))


p = argparse.ArgumentParser()
p.add_argument("room")
p.add_argument("--signal", default="ws://127.0.0.1:8787")
p.add_argument("--seconds", type=float, default=6)
asyncio.run(main(p.parse_args()))
