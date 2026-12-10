// WebGL stereo renderer with Cardboard-style lens distortion.
//
// Takes a <video> (the WebRTC stream) and draws it twice, once per eye, side by
// side on one canvas. A fragment shader applies the barrel distortion that
// cancels the pincushion distortion of the Cardboard lenses:
//
//   source_radius = r * (1 + k1*r^2 + k2*r^4)
//
// where r is the distance from the lens center. Everything is driven by plain
// parameters so the page can tweak them live.

const VERT = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const FRAG = `
precision highp float;
uniform sampler2D uTex;
uniform vec4  uSrcRect;     // x, y, w, h of this eye's region in video uv (origin top-left)
uniform vec2  uHalfTexel;   // keeps filtering from bleeding into the other eye
uniform float uSrcAspect;   // width / height of that region in pixels
uniform float uAspect;      // width / height of the eye viewport
uniform vec2  uLensCenter;  // lens axis in eye-viewport uv (0..1, origin bottom-left)
uniform float uScale;       // larger = shows more of the source = smaller image
uniform float uK1;
uniform float uK2;
uniform float uDistort;     // 1.0 stereo, 0.0 flat preview
varying vec2 vUv;

void main() {
  // lens-centered coordinates, half-height of the viewport = 1
  vec2 p = (vUv - uLensCenter) * vec2(uAspect * 2.0, 2.0) * uScale;
  float r2 = dot(p, p);
  float f = mix(1.0, 1.0 + uK1 * r2 + uK2 * r2 * r2, uDistort);
  vec2 q = p * f;

  // position inside this eye's source region, 0..1, origin bottom-left
  vec2 local = vec2(0.5) + q * vec2(0.5 / uSrcAspect, 0.5);
  if (local.x < 0.0 || local.x > 1.0 || local.y < 0.0 || local.y > 1.0) {
    gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }
  vec2 uv = vec2(uSrcRect.x + local.x * uSrcRect.z,
                 uSrcRect.y + (1.0 - local.y) * uSrcRect.w);
  uv = clamp(uv, uSrcRect.xy + uHalfTexel, uSrcRect.xy + uSrcRect.zw - uHalfTexel);
  gl_FragColor = vec4(texture2D(uTex, uv).rgb, 1.0);
}`;

// Scale that makes the default distortion fill a typical Cardboard eye view.
const BASE_SCALE = 0.6;

export const DEFAULT_PARAMS = {
  view: "stereo",   // "stereo" | "flat"
  layout: "mono",   // "mono" | "sbs" (side by side) | "tb" (top bottom)
  swapEyes: false,
  k1: 0.34,
  k2: 0.55,
  size: 1.0,        // image size, 1.0 = fills the lens at default distortion
  lensOffset: 0.0,  // + moves both lens centers toward the nose (eye-uv units)
  lensY: 0.0,       // + moves both lens centers up
};

export class StereoRenderer {
  constructor(canvas, video) {
    this.canvas = canvas;
    this.video = video;
    this.params = { ...DEFAULT_PARAMS };
    this.framesPresented = 0;   // counts new video frames uploaded
    this._newFrame = false;
    this._raf = 0;

    const gl = canvas.getContext("webgl", {
      antialias: false,
      alpha: false,
      depth: false,
      stencil: false,
      desynchronized: true,
      powerPreference: "high-performance",
    });
    if (!gl) throw new Error("WebGL is not available in this browser");
    this.gl = gl;

    const prog = this._program(VERT, FRAG);
    gl.useProgram(prog);
    this.loc = {};
    for (const n of ["uTex", "uSrcRect", "uHalfTexel", "uSrcAspect", "uAspect",
                     "uLensCenter", "uScale", "uK1", "uK2", "uDistort"]) {
      this.loc[n] = gl.getUniformLocation(prog, n);
    }

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const aPos = gl.getAttribLocation(prog, "aPos");
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

    this.tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    // 1x1 black placeholder until the first video frame arrives
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    gl.uniform1i(this.loc.uTex, 0);
    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.SCISSOR_TEST);

    this.resize();
    addEventListener("resize", () => this.resize());
    addEventListener("orientationchange", () => setTimeout(() => this.resize(), 200));
  }

  setParams(p) { Object.assign(this.params, p); }

  resize() {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(2, Math.round(this.canvas.clientWidth * dpr));
    const h = Math.max(2, Math.round(this.canvas.clientHeight * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
  }

  start() {
    if (this._raf) return;
    const v = this.video;
    if (v.requestVideoFrameCallback) {
      const onFrame = () => { this._newFrame = true; v.requestVideoFrameCallback(onFrame); };
      v.requestVideoFrameCallback(onFrame);
    }
    const tick = () => { this._raf = requestAnimationFrame(tick); this._draw(); };
    this._raf = requestAnimationFrame(tick);
  }

  stop() {
    cancelAnimationFrame(this._raf);
    this._raf = 0;
  }

  _program(vs, fs) {
    const gl = this.gl;
    const mk = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, mk(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return p;
  }

  _uploadFrame() {
    const v = this.video;
    if (v.readyState < 2 || !v.videoWidth) return false;
    const hasRvfc = !!v.requestVideoFrameCallback;
    if (hasRvfc && !this._newFrame) return true; // keep the previous texture
    this._newFrame = false;
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, v);
    this.framesPresented++;
    return true;
  }

  _drawRegion(x, y, w, h, o) {
    const gl = this.gl;
    gl.viewport(x, y, w, h);
    gl.scissor(x, y, w, h);
    gl.uniform4fv(this.loc.uSrcRect, o.rect);
    gl.uniform1f(this.loc.uSrcAspect, o.srcAspect);
    gl.uniform1f(this.loc.uAspect, w / h);
    gl.uniform2f(this.loc.uLensCenter, o.center[0], o.center[1]);
    gl.uniform1f(this.loc.uScale, o.scale);
    gl.uniform1f(this.loc.uDistort, o.distort);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  _draw() {
    const gl = this.gl;
    const W = this.canvas.width, H = this.canvas.height;
    gl.viewport(0, 0, W, H);
    gl.scissor(0, 0, W, H);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    if (!this._uploadFrame()) return;
    const v = this.video, P = this.params;
    const vw = v.videoWidth, vh = v.videoHeight;
    gl.uniform2f(this.loc.uHalfTexel, 0.5 / vw, 0.5 / vh);
    gl.uniform1f(this.loc.uK1, P.k1);
    gl.uniform1f(this.loc.uK2, P.k2);

    if (P.view === "flat") {
      const srcAspect = vw / vh;
      const aspect = W / H;
      this._drawRegion(0, 0, W, H, {
        rect: [0, 0, 1, 1], srcAspect, center: [0.5, 0.5],
        scale: Math.max(1, srcAspect / aspect), distort: 0,
      });
      return;
    }

    let rects, srcAspect;
    if (P.layout === "sbs") {
      rects = [[0, 0, 0.5, 1], [0.5, 0, 0.5, 1]];
      srcAspect = (vw / 2) / vh;
    } else if (P.layout === "tb") {
      rects = [[0, 0, 1, 0.5], [0, 0.5, 1, 0.5]];
      srcAspect = vw / (vh / 2);
    } else {
      rects = [[0, 0, 1, 1], [0, 0, 1, 1]];
      srcAspect = vw / vh;
    }
    if (P.swapEyes) rects.reverse();

    const half = Math.floor(W / 2);
    const scale = BASE_SCALE / Math.max(0.1, P.size);
    const cy = 0.5 + P.lensY;
    // left lens center moves right (toward the nose), right lens center moves left
    this._drawRegion(0, 0, half, H, {
      rect: rects[0], srcAspect, center: [0.5 + P.lensOffset, cy], scale, distort: 1,
    });
    this._drawRegion(half, 0, W - half, H, {
      rect: rects[1], srcAspect, center: [0.5 - P.lensOffset, cy], scale, distort: 1,
    });
  }
}
