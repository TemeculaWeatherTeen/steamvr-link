# SteamVR driver (next step)

This folder is reserved for the C++ OpenVR driver that turns the head
orientation from `host/host.py` into a SteamVR headset. It does not exist yet.

## What the driver receives

`host.py` sends one UDP packet per orientation update to `127.0.0.1:9876`
(change it with `--udp HOST:PORT`). Each packet is 32 bytes, little-endian:

| offset | type      | meaning                                   |
|-------:|-----------|-------------------------------------------|
| 0      | char[4]   | magic `VRQ1`                              |
| 4      | uint32    | sequence number                           |
| 8      | float32×4 | head quaternion x, y, z, w                |
| 24     | float64   | phone clock in ms (`performance.now()`)   |

The quaternion is already in the OpenVR frame (right-handed, +Y up, -Z forward)
and already includes the recenter offset. Position is always (0, 1.6, 0) until
6DoF exists.

To see live packets without the driver: `python tools/udp_listen.py`.

## Plan

1. Start from Valve's `driver_null` sample in https://github.com/ValveSoftware/openvr
   (`samples/driver_null`).
2. Report one HMD, read the UDP socket on a thread, and call
   `vr::VRServerDriverHost()->TrackedDevicePoseUpdated` with the latest
   quaternion.
3. Frames: first mirror the SteamVR window with `host.py --source screen`.
   Later, implement `IVRDriverDirectModeComponent` and hardware-encode the
   compositor textures (see ALVR's source) for much lower latency.
