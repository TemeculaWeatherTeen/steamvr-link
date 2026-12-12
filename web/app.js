// Phone-side app: WebRTC receive, head orientation send, settings, gestures.
import { StereoRenderer, DEFAULT_PARAMS } from "./stereo.js";
import { PoseTracker, orientationToQuat } from "./timewarp.js";

const $ = (id) => document.getElementById(id);
const cfg = window.VR_CONFIG || {};
const qs = new URLSearchParams(location.search);
const STUN = "stun:stun.cloudflare.com:3478";

const canvas = $("gl");
const video = $("v");
const panel = $("panel");

// ---------------------------------------------------------------- settings
const SCHEMA = [
  { key: "view", label: "View", type: "select",
    options: [["stereo", "Stereo (Cardboard)"], ["flat", "Flat preview"]] },
  { key: "layout", label: "Video layout", type: "select",
    options: [["mono", "Mono (same image in both eyes)"], ["sbs", "Side by side stereo"], ["tb", "Top and bottom stereo"]] },
  { key: "swapEyes", label: "Swap eyes", type: "check" },
  { key: "timewarp", label: "Timewarp (needs side by side)", type: "check" },
  { key: "warpFov", label: "Timewarp FOV (match driver)", type: "range", min: 60, max: 130, step: 1, digits: 0 },
  { key: "size", label: "Image size", type: "range", min: 0.5, max: 1.5, step: 0.01, digits: 2 },
  { key: "k1", label: "Distortion k1", type: "range", min: 0, max: 1, step: 0.01, digits: 2 },
  { key: "k2", label: "Distortion k2", type: "range", min: 0, max: 1, step: 0.01, digits: 2 },
  { key: "lensOffset", label: "Lens spacing", type: "range", min: -0.2, max: 0.2, step: 0.005, digits: 3 },
  { key: "lensY", label: "Lens height", type: "range", min: -0.2, max: 0.2, step: 0.005, digits: 3 },
];

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

let settings = { ...DEFAULT_PARAMS };
try { Object.assign(settings, JSON.parse(store.get("vr-settings") || "{}")); } catch { /* ignore */ }

const tracker = new PoseTracker();
let renderer = null;
try {
  renderer = new StereoRenderer(canvas, video);
  renderer.tracker = tracker;
  renderer.setParams(settings);
  renderer.start();
} catch (err) {
  setStatus("WebGL failed: " + err.message, true);
}

function applySettings() {
  renderer?.setParams(settings);
  store.set("vr-settings", JSON.stringify(settings));
}

function buildControls() {
  const box = $("controls");
  box.textContent = "";
  for (const c of SCHEMA) {
    const row = document.createElement("div");
    row.className = "row" + (c.type === "check" ? " check" : "");
    if (c.type === "range") {
      row.innerHTML = `<div class="top"><span>${c.label}</span><output></output></div>` +
        `<input type="range" min="${c.min}" max="${c.max}" step="${c.step}">`;
      const input = row.querySelector("input");
      const out = row.querySelector("output");
      input.value = settings[c.key];
      out.textContent = Number(settings[c.key]).toFixed(c.digits);
      input.oninput = () => {
        settings[c.key] = parseFloat(input.value);
        out.textContent = settings[c.key].toFixed(c.digits);
        applySettings();
      };
    } else if (c.type === "select") {
      row.innerHTML = `<label>${c.label}<select></select></label>`;
      const sel = row.querySelector("select");
      for (const [val, text] of c.options) sel.add(new Option(text, val));
      sel.value = settings[c.key];
      sel.onchange = () => { settings[c.key] = sel.value; applySettings(); };
    } else {
      row.innerHTML = `<label><input type="checkbox"> ${c.label}</label>`;
      const box2 = row.querySelector("input");
      box2.checked = !!settings[c.key];
      box2.onchange = () => { settings[c.key] = box2.checked; applySettings(); };
    }
    box.appendChild(row);
  }
}
buildControls();

$("reset").onclick = () => {
  settings = { ...DEFAULT_PARAMS };
  applySettings();
  buildControls();
};

// ---------------------------------------------------------------- UI helpers
function setStatus(text, bad = false) {
  const el = $("status");
  el.textContent = text;
  el.classList.toggle("bad", bad);
}

$("room").value = qs.get("room") || store.get("vr-room") || "";
$("signal").value = qs.get("signal") || store.get("vr-signal") || cfg.signalUrl || "";

function enterLive() {
  document.body.classList.add("live");
  $("resume").hidden = false;
  panel.hidden = true;
}
function togglePanel() { panel.hidden = !panel.hidden; }
$("resume").onclick = () => { panel.hidden = true; };

// ---------------------------------------------------------------- state
let running = false;
let signalUrl = "";
let room = "";
let ws = null;
let pc = null;
let ch = null;
let retryTimer = 0;
let heartbeat = 0;
let wakeLock = null;
let rtt = null;

// ---------------------------------------------------------------- sensors
function onOrient(e) {
  if (e.alpha == null) return;
  const ang = screen.orientation ? screen.orientation.angle : (window.orientation || 0);
  const t = Math.round(performance.now() * 10) / 10;   // exactly what the PC will echo back in the video stamp
  // Same numbers as sent below, so the phone's pose history matches the PC's exactly.
  const a = +e.alpha.toFixed(3), b = +e.beta.toFixed(3), g = +e.gamma.toFixed(3);
  tracker.push(t, orientationToQuat(a, b, g, ang));
  if (!ch || ch.readyState !== "open") return;
  // P,alpha,beta,gamma,screenAngle,phoneTimeMs
  ch.send(`P,${a.toFixed(3)},${b.toFixed(3)},${g.toFixed(3)},${ang},${t.toFixed(1)}`);
}

function recenter() {
  if (ch && ch.readyState === "open") ch.send("R");
}

async function keepAwake() {
  try { wakeLock = await navigator.wakeLock?.request("screen"); } catch { /* not allowed */ }
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && running) keepAwake();
});

// ---------------------------------------------------------------- signaling + WebRTC
function sendSignal(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}
const hello = () => sendSignal({ type: "hello", role: "phone" });

function connectSignaling() {
  clearTimeout(retryTimer);
  setStatus("Contacting signaling server…");
  let sock;
  try {
    sock = new WebSocket(`${signalUrl}/?room=${encodeURIComponent(room)}`);
  } catch (err) {
    setStatus("Bad signaling URL: " + err.message, true);
    return;
  }
  ws = sock;
  sock.onopen = () => {
    setStatus("Waiting for the PC…");
    hello();
    clearInterval(heartbeat);
    heartbeat = setInterval(() => sendSignal({ type: "ping" }), 20000);
  };
  sock.onmessage = async (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (m.type === "hello" && m.role === "pc") hello();
    else if (m.type === "offer") handleOffer(m.sdp).catch((e) => setStatus("Connection error: " + e.message, true));
  };
  sock.onclose = () => {
    clearInterval(heartbeat);
    if (running && ws === sock) {
      setStatus("Signaling lost, retrying…", true);
      retryTimer = setTimeout(connectSignaling, 2000);
    }
  };
}

function iceComplete(conn) {
  return new Promise((resolve) => {
    if (conn.iceGatheringState === "complete") return resolve();
    const done = () => { if (conn.iceGatheringState === "complete") resolve(); };
    conn.addEventListener("icegatheringstatechange", done);
    setTimeout(resolve, 2500); // good enough on a LAN
  });
}

function closePeer() {
  if (pc) { pc.onconnectionstatechange = null; pc.close(); }
  pc = null; ch = null; rtt = null;
}

async function handleOffer(sdp) {
  closePeer();
  const conn = new RTCPeerConnection({ iceServers: [{ urls: STUN }] });
  pc = conn;

  conn.ondatachannel = (e) => {
    ch = e.channel;
    ch.onmessage = (m) => {
      if (typeof m.data === "string" && m.data[0] === "T") {
        rtt = performance.now() - parseFloat(m.data.slice(2));
      }
    };
  };
  conn.ontrack = (e) => {
    video.srcObject = e.streams[0] || new MediaStream([e.track]);
    video.play().catch(() => {});
    try {
      if ("jitterBufferTarget" in e.receiver) e.receiver.jitterBufferTarget = 0;
      if ("playoutDelayHint" in e.receiver) e.receiver.playoutDelayHint = 0;
    } catch { /* not supported */ }
    enterLive();
  };
  conn.onconnectionstatechange = () => {
    if (conn !== pc) return;
    const s = conn.connectionState;
    if (s === "connected") setStatus("Connected");
    else if (s === "connecting") setStatus("Connecting to PC…");
    else if (s === "failed" || s === "disconnected") {
      setStatus("Lost the PC, reconnecting…", true);
      setTimeout(() => { if (conn === pc && conn.connectionState !== "connected") hello(); }, 1500);
    }
  };

  await conn.setRemoteDescription({ type: "offer", sdp });
  await conn.setLocalDescription(await conn.createAnswer());
  await iceComplete(conn);
  if (conn !== pc) return;
  sendSignal({ type: "answer", sdp: conn.localDescription.sdp });
}

// ---------------------------------------------------------------- start button
$("start").onclick = async () => {
  room = $("room").value.trim();
  signalUrl = $("signal").value.trim().replace(/\/+$/, "");
  if (room.length < 8) return setStatus("Room code must be at least 8 characters.", true);
  if (!/^wss?:\/\//.test(signalUrl)) return setStatus("Signaling URL must start with wss://", true);
  store.set("vr-room", room);
  store.set("vr-signal", signalUrl);

  // iOS only shows the motion prompt from inside a tap handler.
  if (typeof DeviceOrientationEvent !== "undefined" &&
      typeof DeviceOrientationEvent.requestPermission === "function") {
    let result = "denied";
    try { result = await DeviceOrientationEvent.requestPermission(); } catch { /* fall through */ }
    if (result !== "granted") {
      return setStatus("Motion access denied. Fully close Safari, reopen the page, tap Start and choose Allow.", true);
    }
  }
  addEventListener("deviceorientation", onOrient);
  keepAwake();
  running = true;
  connectSignaling();
};

// ---------------------------------------------------------------- gestures
// Tap = recenter. Hold ~0.7 s or tap with two fingers = open the panel.
let holdTimer = 0;
let handled = false;
canvas.addEventListener("touchstart", (e) => {
  e.preventDefault();
  clearTimeout(holdTimer);
  if (e.touches.length >= 2) { handled = true; togglePanel(); return; }
  handled = false;
  holdTimer = setTimeout(() => { handled = true; togglePanel(); }, 700);
}, { passive: false });
canvas.addEventListener("touchend", (e) => {
  e.preventDefault();
  clearTimeout(holdTimer);
  if (!handled && e.touches.length === 0) recenter();
}, { passive: false });
canvas.addEventListener("touchcancel", () => clearTimeout(holdTimer));

// ---------------------------------------------------------------- stats
let lastFrames = 0;
setInterval(() => {
  if (ch && ch.readyState === "open") ch.send(`T,${performance.now().toFixed(1)}`);
  if (!renderer || !running) return;
  const fps = renderer.framesPresented - lastFrames;
  lastFrames = renderer.framesPresented;
  const parts = [];
  if (video.videoWidth) parts.push(`${video.videoWidth}×${video.videoHeight}`);
  parts.push(`${fps} fps`);
  if (rtt != null) parts.push(`link ${rtt.toFixed(0)} ms`);
  if (renderer.warpActive) parts.push("warp on");
  $("stats").textContent = parts.join("  ·  ");
}, 1000);
