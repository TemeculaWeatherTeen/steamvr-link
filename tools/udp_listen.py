#!/usr/bin/env python3
"""Prints the orientation packets that host.py sends to the SteamVR driver."""
import socket
import struct
import sys

PACKET = struct.Struct("<4sI4fd")
port = int(sys.argv[1]) if len(sys.argv) > 1 else 9876
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.bind(("127.0.0.1", port))
print(f"listening on udp://127.0.0.1:{port}")
n = 0
while True:
    data, _ = s.recvfrom(256)
    if len(data) != PACKET.size:
        continue
    magic, seq, x, y, z, w, t = PACKET.unpack(data)
    if magic != b"VRQ1":
        continue
    n += 1
    if n % 10 == 0:
        print(f"seq={seq:6d} q=({x:+.3f} {y:+.3f} {z:+.3f} {w:+.3f})")
