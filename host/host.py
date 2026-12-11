#!/usr/bin/env python3
"""PC side of Cardboard SteamVR.

Streams video to the phone over WebRTC, receives head orientation on a data
channel, and forwards the orientation as UDP packets to localhost, where the
(future) SteamVR driver reads it.

    python host.py YOUR-LONG-ROOM-CODE --signal wss://vr-signal.YOU.workers.dev
    python host.py YOUR-LONG-ROOM-CODE --source pattern     # no screen capture
"""
import argparse
import asyncio
import fractions
import json
import logging
import os
import socket
import struct
import time
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import websockets
from av import VideoFrame
from aiortc import (MediaStreamTrack, RTCConfiguration, RTCIceServer,
                    RTCPeerConnection, RTCRtpSender, RTCSessionDescription)

from pose import HeadPose

log = logging.getLogger("host")
STUN = "stun:stun.cloudflare.com:3478"
# UDP packet to the driver: magic, seq, quaternion x y z w (float32), phone time ms (float64)
PACKET = struct.Struct("<4sI4fd")
MAGIC = b"VRQ1"


# --------------------------------------------------------------------- video
def make_pattern(w, h):
    """Side-by-side test image: grid + rings per eye, handy for lens tuning."""
    img = np.zeros((h, w, 3), np.uint8)
    half = w // 2
    img[:, :half] = (60, 30, 20)   # BGR, bluish
    img[:, half:] = (20, 30, 60)   # reddish
    step = max(8, h // 12)
    yy, xx = np.mgrid[0:h, 0:half]
    cx, cy = half / 2, h / 2
    for x0 in (0, half):
        view = img[:, x0:x0 + half]
        for k in range(-int(cx // step) - 1, int(cx // step) + 2):
            x = int(cx + k * step)
            if 0 <= x < half:
                view[:, max(0, x - 1):x + 1] = (200, 200, 200) if k else (255, 255, 255)
        for k in range(-int(cy // step) - 1, int(cy // step) + 2):
            y = int(cy + k * step)
            if 0 <= y < h:
                view[max(0, y - 1):y + 1, :] = (200, 200, 200) if k else (255, 255, 255)
    dist = np.hypot(xx - cx, yy - cy)
    ring = (np.abs((dist % (h / 6)) - 0) < 1.5)
    for x0 in (0, half):
        img[:, x0:x0 + half][ring] = (80, 220, 120)
    return img


class VideoSource(MediaStreamTrack):
    kind = "video"

    def __init__(self, source, width, height, fps, monitor, region=None, capture="dxgi"):
        super().__init__()
        self.source, self.w, self.h, self.fps, self.monitor = source, width, height, fps, monitor
        self.region = region  # (left, top, width, height) in desktop pixels, or None for the whole monitor
        self._pool = ThreadPoolExecutor(max_workers=1)  # mss handles are per-thread
        self.capture = capture
        self._dx = None
        self._dx_failed = False
        self._last_screen = None
        self._sct = None
        self._base = None
        self._t0 = None
        self._n = 0

    def _grab_screen(self):
        """Returns a BGRA numpy array, or None. Runs on the capture thread."""
        if self.capture == "dxgi" and self._dx is None and not self._dx_failed:
            try:
                import dxcam
                try:
                    self._dx = dxcam.create(output_idx=self.monitor - 1, output_color="BGRA",
                                            processor_backend="numpy")
                except Exception:
                    self._dx = dxcam.create(output_idx=self.monitor - 1, output_color="BGRA")
                log.info("screen capture: DXGI desktop duplication (works with fullscreen windows)")
            except Exception as e:
                self._dx_failed = True
                log.warning("DXGI capture unavailable (%s), falling back to mss. "
                            "Fullscreen windows will not be captured. Try: pip install dxcam", e)
        if self._dx is not None:
            region = None
            if self.region:
                l, t, rw, rh = self.region
                region = (l, t, l + rw, t + rh)
            # new_frame_only=False: when the screen has not changed, reuse the last frame
            frame = self._dx.grab(region=region, new_frame_only=False)
            if frame is not None:
                self._last_screen = frame
            return self._last_screen
        import mss
        if self._sct is None:
            self._sct = mss.mss()
            if self.region:
                l, t, rw, rh = self.region
                self._mon = {"left": l, "top": t, "width": rw, "height": rh}
            else:
                self._mon = self._sct.monitors[self.monitor]
        shot = self._sct.grab(self._mon)
        return np.frombuffer(shot.bgra, np.uint8).reshape(shot.height, shot.width, 4)

    def _make_frame(self, n):
        if self.source == "pattern":
            if self._base is None:
                self._base = make_pattern(self.w, self.h)
            img = self._base.copy()
            half = self.w // 2
            x = (n * 6) % half
            for x0 in (0, half):
                img[:, x0 + x:x0 + min(x + 6, half)] = (255, 255, 255)
            frame = VideoFrame.from_ndarray(img, format="bgr24")
        else:
            arr = self._grab_screen()
            if arr is None:
                arr = np.zeros((self.h, self.w, 4), np.uint8)   # nothing captured yet
            frame = VideoFrame.from_ndarray(arr, format="bgra")
        return frame.reformat(width=self.w, height=self.h, format="yuv420p")

    async def recv(self):
        now = time.monotonic()
        if self._t0 is None or now - (self._t0 + self._n / self.fps) > 1.0:
            self._t0, self._n = now, 0   # first frame, or we fell far behind: resync
        target = self._t0 + self._n / self.fps
        if target > now:
            await asyncio.sleep(target - now)
        loop = asyncio.get_running_loop()
        frame = await loop.run_in_executor(self._pool, self._make_frame, self._n)
        frame.pts = int((time.monotonic() - self._t0) * 90000)
        frame.time_base = fractions.Fraction(1, 90000)
        self._n += 1
        return frame

    def stop(self):
        super().stop()
        self._pool.shutdown(wait=False)


def set_bitrate(mbps):
    """aiortc defaults to ~1 Mbit/s, far too low. These are module constants."""
    bps = int(mbps * 1_000_000)
    for name in ("aiortc.codecs.h264", "aiortc.codecs.vpx"):
        try:
            mod = __import__(name, fromlist=["x"])
            mod.DEFAULT_BITRATE = bps
            mod.MAX_BITRATE = bps
            mod.MIN_BITRATE = min(getattr(mod, "MIN_BITRATE", bps), bps)
        except Exception as e:  # aiortc internals moved
            log.warning("could not set bitrate on %s: %s", name, e)


# ---------------------------------------------------------------------- main
class Host:
    def __init__(self, args):
        self.args = args
        self.pose = HeadPose()
        self.seq = 0
        self.last_log = 0.0
        self.udp = None
        if args.udp:
            host, port = args.udp.rsplit(":", 1)
            self.udp_addr = (host, int(port))
            self.udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)

    def on_channel_message(self, ch, m):
        if not isinstance(m, str) or not m:
            return
        c = m[0]
        if c == "P":
            try:
                _, a, b, g, ang, t = m.split(",")
                q = self.pose.update(float(a), float(b), float(g), float(ang))
            except ValueError:
                return
            self.seq += 1
            if self.udp:
                self.udp.sendto(PACKET.pack(MAGIC, self.seq, *q, float(t)), self.udp_addr)
            now = time.monotonic()
            if self.args.verbose and now - self.last_log > 0.5:
                self.last_log = now
                log.info("pose q=(%.3f %.3f %.3f %.3f)", *q)
        elif c == "R":
            self.pose.recenter()
            log.info("recentered")
        elif c == "T":
            ch.send(m)   # echo for the phone's latency readout

    def make_pc(self):
        a = self.args
        pc = RTCPeerConnection(RTCConfiguration([RTCIceServer(STUN)]))
        pc.addTrack(VideoSource(a.source, a.width, a.height, a.fps, a.monitor, a.region, a.capture))
        h264 = [c for c in RTCRtpSender.getCapabilities("video").codecs if c.mimeType == "video/H264"]
        if h264:
            for t in pc.getTransceivers():
                if t.kind == "video":
                    t.setCodecPreferences(h264)
        else:
            log.warning("no H.264 encoder available, falling back to the default codec")
        ch = pc.createDataChannel("pose", ordered=False, maxRetransmits=0)
        ch.on("message", lambda m: self.on_channel_message(ch, m))

        @pc.on("connectionstatechange")
        async def _():
            log.info("peer connection: %s", pc.connectionState)
        return pc

    async def run(self):
        url = f"{self.args.signal.rstrip('/')}/?room={self.args.room}"
        while True:
            try:
                async with websockets.connect(url) as ws:
                    log.info("signaling connected, waiting for the phone")
                    pc = None
                    await ws.send(json.dumps({"type": "hello", "role": "pc"}))
                    async for raw in ws:
                        m = json.loads(raw)
                        if m.get("type") == "hello" and m.get("role") == "phone":
                            if pc:
                                await pc.close()
                            pc = self.make_pc()
                            await pc.setLocalDescription(await pc.createOffer())
                            d = pc.localDescription
                            await ws.send(json.dumps({"type": d.type, "sdp": d.sdp}))
                        elif m.get("type") == "answer" and pc:
                            await pc.setRemoteDescription(
                                RTCSessionDescription(sdp=m["sdp"], type="answer"))
            except (OSError, websockets.WebSocketException) as e:
                log.warning("signaling lost (%s), retrying in 2s", e)
                await asyncio.sleep(2)


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("room", help="room code, 8+ characters, same as typed on the phone")
    p.add_argument("--signal", default=os.environ.get("VR_SIGNAL"),
                   help="wss:// URL of the Cloudflare Worker (or set VR_SIGNAL)")
    p.add_argument("--source", choices=["screen", "pattern"], default="screen")
    p.add_argument("--monitor", type=int, default=1, help="mss monitor index (1 = primary)")
    p.add_argument("--capture", choices=["dxgi", "mss"], default="dxgi",
                   help="screen capture method. dxgi (default) also sees fullscreen windows; "
                        "mss is the simple fallback")
    p.add_argument("--region", help="capture only this rectangle: LEFT,TOP,WIDTH,HEIGHT "
                   "(the SteamVR window, see windowX/Y/Width/Height in the driver settings)")
    p.add_argument("--size", default="1280x720", help="stream size WxH")
    p.add_argument("--fps", type=int, default=30)
    p.add_argument("--bitrate", type=float, default=8.0, help="video bitrate in Mbit/s")
    p.add_argument("--udp", default="127.0.0.1:9876", help="HOST:PORT for the SteamVR driver, '' to disable")
    p.add_argument("-v", "--verbose", action="store_true")
    a = p.parse_args()
    if not a.signal:
        p.error("--signal is required (or set the VR_SIGNAL environment variable)")
    if len(a.room) < 8:
        p.error("room code must be at least 8 characters")
    a.region = tuple(int(v) for v in a.region.split(",")) if a.region else None
    if a.region and len(a.region) != 4:
        p.error("--region needs LEFT,TOP,WIDTH,HEIGHT")
    a.width, a.height = (int(v) for v in a.size.lower().split("x"))
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", datefmt="%H:%M:%S")
    set_bitrate(a.bitrate)
    try:
        asyncio.run(Host(a).run())
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
