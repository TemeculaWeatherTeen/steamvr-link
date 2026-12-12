// Rotational timewarp support.
//
// The PC stamps every video frame with the phone-clock time (ms, low 12 bits plus a CRC) of the head pose
// the frame was rendered with. The stamp is drawn into the top-left corner of the picture as 24
// black/white blocks of 16x16 pixels (see host.py, write_tag). The phone keeps a short history of
// its own head orientations, finds the one that matches the stamp, and the shader rotates the
// picture by the difference between that pose and the current pose.
//
// The orientation math below is a port of host/pose.py so both sides agree exactly. The yaw
// recenter offset cancels out of the difference, so it does not need to be known here.

export const TAG_BLOCKS = 24;
export const TAG_BLOCK_PX = 16;   // block size in stream pixels (one H.264 macroblock)
export const TAG_BAND_PX = 16;    // height of the stamp band at the top of the video

// Quaternions are [x, y, z, w].
export function qMul(a, b) {
  const [ax, ay, az, aw] = a, [bx, by, bz, bw] = b;
  return [
    ax * bw + aw * bx + ay * bz - az * by,
    ay * bw + aw * by + az * bx - ax * bz,
    az * bw + aw * bz + ax * by - ay * bx,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}
export const qConj = (q) => [-q[0], -q[1], -q[2], q[3]];

function qAxisAngle(axis, angle) {
  const s = Math.sin(angle / 2);
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(angle / 2)];
}

function qFromEulerYXZ(x, y, z) {
  const c1 = Math.cos(x / 2), c2 = Math.cos(y / 2), c3 = Math.cos(z / 2);
  const s1 = Math.sin(x / 2), s2 = Math.sin(y / 2), s3 = Math.sin(z / 2);
  return [
    s1 * c2 * c3 + c1 * s2 * s3,
    c1 * s2 * c3 - s1 * c2 * s3,
    c1 * c2 * s3 - s1 * s2 * c3,
    c1 * c2 * c3 + s1 * s2 * s3,
  ];
}

const Q_CAMERA = [-Math.SQRT1_2, 0, 0, Math.SQRT1_2];   // -90 deg about X
const RAD = Math.PI / 180;

export function qNormalize(q) {
  const n = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return [q[0] / n, q[1] / n, q[2] / n, q[3] / n];
}

// Same as orientation_to_quat() in host/pose.py.
export function orientationToQuat(alphaDeg, betaDeg, gammaDeg, screenAngleDeg) {
  let q = qFromEulerYXZ(betaDeg * RAD, alphaDeg * RAD, -gammaDeg * RAD);
  q = qMul(q, Q_CAMERA);
  q = qMul(q, qAxisAngle([0, 0, 1], -screenAngleDeg * RAD));
  return qNormalize(q);
}

// Column-major 3x3 matrix (what uniformMatrix3fv wants) for a unit quaternion.
export function qToMat3(q) {
  const [x, y, z, w] = q;
  const xx = x * x, yy = y * y, zz = z * z, xy = x * y, xz = x * z, yz = y * z, wx = w * x, wy = w * y, wz = w * z;
  return new Float32Array([
    1 - 2 * (yy + zz), 2 * (xy + wz), 2 * (xz - wy),
    2 * (xy - wz), 1 - 2 * (xx + zz), 2 * (yz + wx),
    2 * (xz + wy), 2 * (yz - wx), 1 - 2 * (xx + yy),
  ]);
}

export const IDENTITY_MAT3 = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);

export const TAG_MASK = 0xFFF;   // 12 bits of the phone clock in ms: wraps every 4.1 s, far longer than the latency

function crc8(b0, b1) {
  let c = 0;
  for (const b of [b0, b1]) {
    c ^= b;
    for (let i = 0; i < 8; i++) c = (c & 0x80) ? ((c << 1) ^ 0x07) & 0xFF : (c << 1) & 0xFF;
  }
  return c;
}

// Decode the 24 stamp bits (array of 0/1) -> 12-bit tag, or -1 if the sync/checksum is wrong.
// Layout: 4 sync bits 1,0,1,0 | 12 bits of time, MSB first | 8 bit CRC-8 (poly 0x07) of the time.
export function decodeTag(bits) {
  if (bits.length < TAG_BLOCKS) return -1;
  if (bits[0] !== 1 || bits[1] !== 0 || bits[2] !== 1 || bits[3] !== 0) return -1;
  let v = 0;
  for (let i = 4; i < 16; i++) v = (v << 1) | bits[i];
  let c = 0;
  for (let i = 16; i < 24; i++) c = (c << 1) | bits[i];
  return crc8(v >> 8, v & 255) === c ? v : -1;
}

// Recent head orientations from this phone, keyed by the low 12 bits of their timestamp.
export class PoseTracker {
  constructor(size = 360) {
    this.size = size;
    this.tags = new Int32Array(size).fill(-1);
    this.quats = new Array(size).fill(null);
    this.head = 0;          // next slot to write
    this.current = [0, 0, 0, 1];
    this.hasPose = false;
  }

  // tMs is exactly the number sent to the PC in the P message (performance.now()).
  push(tMs, q) {
    const i = this.head;
    this.tags[i] = Math.round(tMs) & TAG_MASK;
    this.quats[i] = q;
    this.head = (i + 1) % this.size;
    this.current = q;
    this.hasPose = true;
  }

  // Orientation that went with this tag, or null. Newest first, so a stale duplicate can't win.
  lookup(tag) {
    for (let n = 1; n <= this.size; n++) {
      const i = (this.head - n + this.size) % this.size;
      if (this.tags[i] === tag) return this.quats[i];
    }
    return null;
  }

  // Rotation taking a direction in the current head frame to the frame the video was rendered in.
  deltaMat3(renderQ) {
    return qToMat3(qNormalize(qMul(qConj(renderQ), this.current)));
  }
}
