# SteamVR driver

A small C++ OpenVR driver that adds one 3DoF headset to SteamVR.

- **Head tracking:** reads the UDP packets from `host/host.py` (`127.0.0.1:9876`)
  and reports them as the HMD pose.
- **Picture:** SteamVR renders both eyes side by side into a desktop window
  (the same trick as Valve's `driver_null` sample). `host.py --source screen`
  captures that window and streams it to the phone.

```
phone ──pose──▶ host.py ──UDP──▶ driver_cardboard.dll ──▶ SteamVR ──▶ window (SBS)
phone ◀─video── host.py ◀──────────── screen capture ◀─────────────────────┘
```

## Get the DLL

**Easiest, no Visual Studio:** push this repo to GitHub. The *Build SteamVR
driver* workflow (`.github/workflows/build-driver.yml`) runs on Windows. Open
the run under the **Actions** tab, download the **cardboard-driver** artifact,
and unzip it so you end up with `driver/cardboard/bin/win64/driver_cardboard.dll`.

**Or build locally** (Visual Studio 2022 with "Desktop development with C++", and CMake):

```
cd driver
cmake -B build -A x64
cmake --build build --config Release
```

The DLL is copied to `cardboard/bin/win64/` automatically.

## Install

Close SteamVR, then in PowerShell, from the `driver` folder:

```
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

This runs `vrpathreg adddriver` for the `cardboard` folder and sets
`forcedDriver`, `activateMultipleDrivers` and `requireHmd` in
`Steam\config\steamvr.vrsettings` (a backup is saved next to it) so SteamVR
starts with no real headset. `.\install.ps1 -Uninstall` reverses it.

## Run it

1. `python host.py YOUR-ROOM --signal wss://... --source screen`
2. Start SteamVR. A window of 1280x720 appears at the top-left of your primary
   monitor showing both eyes side by side. SteamVR should report a headset.
3. On the phone open the page, set **Video layout: Side by side**, press Start.

Pass `--region 0,0,1280,720` to `host.py` to capture just that window instead
of the whole monitor.

`host.py` captures with DXGI desktop duplication (the `dxcam` package) by default,
which also works when the SteamVR window is fullscreen. `--capture mss` is the
simple fallback; it goes black or freezes on fullscreen DirectX windows.

## Settings

Edit `cardboard/resources/settings/default.vrsettings` (section `driver_cardboard`).

| key | default | meaning |
|---|---|---|
| `windowX/Y`, `windowWidth/Height` | 0, 0, 1280, 720 | where the SteamVR window goes (both eyes). Use a negative or large `windowX` for a second monitor |
| `renderWidth/Height` | 640, 720 | per-eye render size; keep `renderWidth` = `windowWidth/2` for a sharp image |
| `displayFrequency` | 60 | what SteamVR targets. `host.py --fps` is separate |
| `horizontalFovDegrees` | 90 | per-eye horizontal FOV; vertical follows the eye's aspect ratio |
| `ipd` | 0.063 | metres |
| `height` | 1.6 | head height; position is fixed (3DoF) |
| `applyHeadModel` | true | SteamVR adds a neck pivot so turning your head shifts the eyes a little |
| `udpPort` | 9876 | must match `host.py --udp` |

Keep `windowWidth`/`windowHeight` equal to `host.py --size`, or the stream gets scaled.

## Packet format

32 bytes, little-endian, sent by `host.py`:

| offset | type | meaning |
|---:|---|---|
| 0 | char[4] | `VRQ1` |
| 4 | uint32 | sequence (older/duplicate packets are dropped) |
| 8 | float32 x4 | quaternion x, y, z, w (OpenVR frame, includes recenter) |
| 24 | float64 | phone clock, ms |

## Test the receiver without SteamVR

```
g++ -std=c++17 -Isrc tests/receiver_test.cpp -o receiver_test -pthread
./receiver_test 9899 & python3 tests/send_packets.py 9899
```

## Logs and debugging

SteamVR logs driver messages to `Steam\logs\vrserver.txt`; search for `cardboard:`.
You should see the window size, `listening on udp 127.0.0.1:9876`, and
`phone orientation is arriving` once the phone connects.

## Not done yet

- Frames still go through a screen capture (extra latency, software H.264).
  A direct-mode driver with hardware encoding is the real fix.
- No pose prediction or velocity, no controllers, no 6DoF.
