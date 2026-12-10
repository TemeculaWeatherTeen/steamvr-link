"""Convert phone DeviceOrientation angles to a head quaternion.

Uses the same math as three.js DeviceOrientationControls, so the result is in a
right-handed, Y-up frame with -Z forward, which is also the OpenVR convention.
Quaternions are (x, y, z, w).
"""
import math


def q_mul(a, b):
    ax, ay, az, aw = a
    bx, by, bz, bw = b
    return (
        ax * bw + aw * bx + ay * bz - az * by,
        ay * bw + aw * by + az * bx - ax * bz,
        az * bw + aw * bz + ax * by - ay * bx,
        aw * bw - ax * bx - ay * by - az * bz,
    )


def q_axis_angle(axis, angle):
    s = math.sin(angle / 2)
    return (axis[0] * s, axis[1] * s, axis[2] * s, math.cos(angle / 2))


def q_from_euler_yxz(x, y, z):
    c1, c2, c3 = math.cos(x / 2), math.cos(y / 2), math.cos(z / 2)
    s1, s2, s3 = math.sin(x / 2), math.sin(y / 2), math.sin(z / 2)
    return (
        s1 * c2 * c3 + c1 * s2 * s3,
        c1 * s2 * c3 - s1 * c2 * s3,
        c1 * c2 * s3 - s1 * s2 * c3,
        c1 * c2 * c3 + s1 * s2 * s3,
    )


def q_rotate(q, v):
    """Rotate vector v by unit quaternion q."""
    x, y, z, w = q
    vx, vy, vz = v
    # t = 2 * cross(q.xyz, v)
    tx = 2 * (y * vz - z * vy)
    ty = 2 * (z * vx - x * vz)
    tz = 2 * (x * vy - y * vx)
    return (
        vx + w * tx + (y * tz - z * ty),
        vy + w * ty + (z * tx - x * tz),
        vz + w * tz + (x * ty - y * tx),
    )


def q_normalize(q):
    n = math.sqrt(sum(c * c for c in q)) or 1.0
    return tuple(c / n for c in q)


_Q_CAMERA = (-math.sqrt(0.5), 0.0, 0.0, math.sqrt(0.5))  # -90 deg about X


def orientation_to_quat(alpha_deg, beta_deg, gamma_deg, screen_angle_deg):
    a, b, g = map(math.radians, (alpha_deg, beta_deg, gamma_deg))
    orient = math.radians(screen_angle_deg)
    q = q_from_euler_yxz(b, a, -g)
    q = q_mul(q, _Q_CAMERA)  # camera looks out the back of the phone
    q = q_mul(q, q_axis_angle((0, 0, 1), -orient))  # screen rotation
    return q_normalize(q)


class HeadPose:
    """Holds the latest orientation plus a yaw-only recenter offset."""

    def __init__(self):
        self.raw = (0.0, 0.0, 0.0, 1.0)
        self.offset = (0.0, 0.0, 0.0, 1.0)

    def update(self, alpha, beta, gamma, screen_angle):
        self.raw = orientation_to_quat(alpha, beta, gamma, screen_angle)
        return self.output()

    def output(self):
        return q_normalize(q_mul(self.offset, self.raw))

    def recenter(self):
        fx, _fy, fz = q_rotate(self.raw, (0.0, 0.0, -1.0))
        if math.hypot(fx, fz) < 1e-3:  # looking straight up or down
            return
        yaw = math.atan2(-fx, -fz)  # heading of the forward vector about +Y
        self.offset = q_axis_angle((0, 1, 0), -yaw)
