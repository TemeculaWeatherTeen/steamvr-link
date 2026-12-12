# Cardboard SteamVR

Use an iPhone in a Google Cardboard headset as a SteamVR headset, with a
web page on the phone (no App Store app, no certificate profile).

```
iPhone Safari (page on GitHub Pages)                         Windows PC
  head orientation  ──── WebRTC data channel (LAN) ────────▶  host.py ──UDP──▶ SteamVR driver
  stereo + lens shader ◀── WebRTC H.264 video (LAN) ─────────  host.py
        └─────── Cloudflare Worker, handshake only ────────────┘
```

Status: orientation (3DoF) streaming and the stereo renderer work end to end.
The SteamVR driver is written (`driver/README.md`: build, install, run). It
renders into a desktop window that `host.py --source screen` streams to the phone.

## What is in here

| Folder    | What                                                                  |
|-----------|-----------------------------------------------------------------------|
| `web/`    | The phone page: WebRTC, WebGL stereo renderer, settings, gestures      |
| `worker/` | Cloudflare Worker + Durable Object that relays the WebRTC handshake    |
| `host/`   | PC program: video source, WebRTC, pose math, UDP output                |
| `tools/`  | Local signaling server, fake phone, UDP listener for testing           |
| `driver/` | C++ SteamVR driver, install script, packet format                      |

## Setup

You need Node.js (for Wrangler), Python 3.10+, a GitHub account, and a free
Cloudflare account.

### 1. Deploy the signaling Worker

```
npm i -g wrangler
cd worker
wrangler login
wrangler deploy
```

It prints a URL like `https://vr-signal.YOURNAME.workers.dev`. Your signaling
address is the same with `wss://`.

### 2. Publish the web page

1. Edit `web/config.js` and put your `wss://…` URL in `signalUrl`.
2. Push this repo to GitHub (branch `main`).
3. Repo Settings → Pages → Source: **GitHub Actions**. The included workflow
   publishes `web/` on every push. Your page is at
   `https://USER.github.io/REPO/`.

### 3. Run the PC side

```
cd host
pip install -r requirements.txt
python host.py YOUR-LONG-RANDOM-ROOM-CODE --signal wss://vr-signal.YOURNAME.workers.dev
```

Pick a room code with 8 or more random characters. It is the only thing keeping
strangers out of your room, so do not commit it. Useful options:

- `--source pattern` streams a grid test image instead of your screen.
- `--size 1920x1080 --fps 60 --bitrate 15` for more quality (needs a fast CPU).
- `--monitor 2` captures a different display.

### 4. Open it on the iPhone

1. Turn **off** Portrait Orientation Lock, then open the page in Safari.
2. For true fullscreen, Share → **Add to Home Screen** and launch it from there.
   Tip: open `https://…/?room=CODE` first so the shortcut remembers the code
   (the home-screen app has its own storage).
3. Enter the room code, tap **Start**, and allow motion access.
4. Turn the phone to landscape and put it in the headset.

Controls inside the headset: tap the screen (or the Cardboard button, if it
touches the screen) to recenter. Hold for about a second, or tap with two
fingers, to open the panel.

## Tuning the lenses

Start with **Flat preview** to confirm video arrives, then switch to
**Stereo**. Run `host.py` with `--source pattern`, choose **Side by side stereo**
layout, and adjust until the grid lines look straight through your lenses:

- **Distortion k1 / k2**: curvature. Straight lines near the edges should look straight.
- **Image size**: how much of the view the picture fills.
- **Lens spacing**: nudge until the two images fuse comfortably (your IPD vs the headset).
- **Lens height**: vertical alignment of your eyes with the lenses.

Settings are saved on the phone. The defaults approximate a Cardboard v2.

Video layout: a screen capture of a normal window is **Mono**. If you capture a
SteamVR view that shows both eyes next to each other, use **Side by side**.

## Timewarp

With **Side by side** layout, the phone re-rotates every picture to your *current* head pose
just before showing it, which hides most of the lag when you turn your head and keeps the view
smooth even if the video runs at 20-40 fps. The PC stamps each frame with the time of the head
pose it was rendered with (24 black/white blocks in the top-left corner, hidden by the phone),
and the phone keeps its own pose history to look that pose up. The panel shows "warp on" in
the readout when it is active.

- Turn on **Side by side stereo** in the panel; warp does nothing for Mono.
- **Timewarp FOV** must match `horizontalFovDegrees` in the driver settings (default 90).
- Tune `--warp-offset MS` on the PC (default 40). Turn your head quickly: if the picture still
  trails behind, raise it; if it overshoots and snaps back, lower it. `--no-warp` turns the stamp off.

## Network notes

- The phone and PC should be on the same Wi-Fi subnet (not a guest network
  with client isolation). 5 GHz, with the PC on Ethernet, is much better.
- Allow Python through Windows Firewall when it asks.
- Safari hides its LAN address behind a `.local` name. That is fine here: the PC
  sees the phone's real address when the phone connects to it.
- Only the handshake goes through Cloudflare. Video and head tracking stay on your LAN.

## Troubleshooting

| Symptom | Try |
|---|---|
| Stuck on "Waiting for the PC…" | Same room code on both sides? Is `host.py` running and printing "signaling connected"? |
| "Connecting to PC…" then fails | Firewall, guest Wi-Fi, or a VPN adapter on the PC. Try pausing VPNs. |
| Black screen but connected | Watch the fps readout in the panel. Try **Flat preview**. Make sure the page is open in the foreground. |
| Blocky or soft video | Raise `--bitrate`. The Python encoder is software-only. |
| Heading is off | Tap to recenter. iOS yaw has no absolute reference and can drift slowly. |
| No motion prompt | Fully close Safari, reopen the page, tap Start. Prompt only appears from a tap, on HTTPS. |

## Test without a phone or Cloudflare

```
python tools/local_signal.py &
python tools/udp_listen.py &
cd host && python host.py TESTROOM123 --signal ws://127.0.0.1:8787 --source pattern &
python ../tools/fake_phone.py TESTROOM123
```

## Known limits and roadmap

- Software H.264 in Python, and screen capture instead of SteamVR's compositor:
  expect noticeable lag. Next: direct-mode driver with hardware (NVENC) encoding.
- Rotational timewarp only (no positional), and no pose prediction.
- 3DoF only. Walking around needs ARKit, which needs a native iOS app.
- No controllers: use a gamepad on the PC for now.
- The streamed picture is head-locked. If the link stutters, the world will swim.
