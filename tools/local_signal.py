#!/usr/bin/env python3
"""Tiny local stand-in for the Cloudflare Worker (plain ws://, for testing only).

    python tools/local_signal.py            # listens on ws://127.0.0.1:8787
"""
import asyncio
import sys
from urllib.parse import parse_qs, urlparse

import websockets

rooms = {}


async def handler(ws):
    path = getattr(getattr(ws, "request", None), "path", None) or getattr(ws, "path", "/")
    room = parse_qs(urlparse(path).query).get("room", [""])[0]
    peers = rooms.setdefault(room, set())
    peers.add(ws)
    try:
        async for msg in ws:
            for p in list(peers):
                if p is not ws:
                    await p.send(msg)
    finally:
        peers.discard(ws)


async def main(port):
    async with websockets.serve(handler, "127.0.0.1", port):
        print(f"local signaling on ws://127.0.0.1:{port}")
        await asyncio.Future()

asyncio.run(main(int(sys.argv[1]) if len(sys.argv) > 1 else 8787))
