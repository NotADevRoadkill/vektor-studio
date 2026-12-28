import { evaluateKeyframedValue } from '../state/editorStore';
import { getCachedCubeLut } from '../lib/cubeLut';
import { build25DLayerMvp, buildIdentityMvp, DEFAULT_FOV_DEG } from '../lib/math3d';
import type { AudioReactiveDeltas } from '../lib/speedRamp';
import {
  defaultCaptionStyle,
  type BackgroundFillMode,
  type BlendMode,
  type CaptionCue,
  type CaptionStyleConfig,
  type ChromaKeyConfig,
  type ColorGrade,
  type LutPresetId,
  type MaskConfig,
  type PreviewScale,
  type TimelineClip,
} from '../types/project';

export interface ScopeSample {
  width: number;
  height: number;
  rgba: Uint8Array;
}

const SCOPE_W = 96;
const SCOPE_H = 54;
const scopeListeners = new Set<(sample: ScopeSample) => void>();

export function subscribeScopeSamples(fn: (s: ScopeSample) => void): () => void {
  scopeListeners.add(fn);
  return () => scopeListeners.delete(fn);
}

export function emitScopeSample(sample: ScopeSample): void {
  for (const fn of scopeListeners) fn(sample);
}

export interface RenderLayer {
  clip: TimelineClip;
  source: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement;
  matteSource?: HTMLVideoElement | HTMLImageElement | null;
  localTimeSec: number;
  audioReactiveDelta?: AudioReactiveDeltas;
}

const VERT_SRC = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec2 a_uv;

uniform mat4 u_mvp;

out vec2 v_uv;

void main() {
  gl_Position = u_mvp * vec4(a_pos, 0.0, 1.0);
  v_uv = a_uv;
}
`;

const FRAG_SRC = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 outColor;

uniform sampler2D u_tex;
uniform mediump sampler3D u_lut3d;
uniform int u_hasLut3d;
uniform sampler2D u_maskTex;
uniform sampler2D u_matteTex;
uniform int u_hasMatte;
uniform vec2 u_blurVel;
uniform vec4 u_crop; // left, right, top, bottom
uniform float u_opacity;

// Chroma Key (YCbCr distance + despill)
uniform int u_chromaEnabled;
uniform vec3 u_chromaKeyRgb;
uniform float u_chromaSim;
uniform float u_chromaSmooth;
uniform float u_chromaSpill;

// Feathered Shape / Polygon Mask
uniform int u_maskShape; // 0=none, 1=rect, 2=ellipse, 3=polygon
uniform float u_maskRadius;
uniform float u_maskFeather;
uniform int u_maskInvert;

// Color Grading
uniform float u_exposure;
uniform float u_contrast;
uniform float u_saturation;
uniform float u_vibrance;
uniform float u_temperature;
uniform float u_tint;
uniform float u_highlights;
uniform float u_shadows;
uniform float u_vignette;
uniform vec3 u_lift;
uniform vec3 u_gamma;
uniform vec3 u_gain;
uniform int u_lut;

// Transition
uniform int u_transType; // 0=none, 1=dissolve, 2=dipBlack, 3=dipWhite, 4=wipeL, 5=wipeR, 6=slideL, 7=zoom
uniform float u_transProg; // 0..1 visibility progress

vec3 applyLut(vec3 col, int lutId) {
  if (lutId == 1) {
    // Teal & Orange cinematic split tone
    float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
    vec3 shadowTint = vec3(-0.07, 0.03, 0.11);
    vec3 hiTint = vec3(0.11, 0.03, -0.09);
    col += mix(shadowTint, hiTint, smoothstep(0.15, 0.85, lum));
    col = (col - 0.5) * 1.12 + 0.5;
    float l2 = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = mix(vec3(l2), col, 1.14);
  } else if (lutId == 2) {
    // Kodak 2383 print film curve
    col = (col - 0.5) * 1.16 + 0.5;
    col *= vec3(1.04, 1.01, 0.94);
    col = pow(max(col, 0.0), vec3(0.96, 0.98, 1.03));
  } else if (lutId == 3) {
    // Fuji Eterna soft cinema
    col = mix(col, vec3(dot(col, vec3(0.299, 0.587, 0.114))), 0.14);
    col = (col - 0.5) * 0.94 + 0.51;
    col *= vec3(0.97, 1.01, 1.02);
  } else if (lutId == 4) {
    // Monochrome Noir
    float l = dot(col, vec3(0.25, 0.65, 0.10));
    l = clamp((l - 0.5) * 1.32 + 0.5, 0.0, 1.0);
    col = vec3(l);
  } else if (lutId == 5) {
    // Warm Vintage
    col *= vec3(1.08, 1.02, 0.88);
    col += vec3(0.03, 0.015, -0.01);
  } else if (lutId == 6) {
    // Dramatic B&W (sad/bruh meme zoom)
    float l = dot(col, vec3(0.25, 0.65, 0.10));
    l = clamp((l - 0.5) * 1.52 + 0.46, 0.0, 1.0);
    col = vec3(l);
  } else if (lutId == 7) {
    // Deep Fry (hyper-contrast + saturated meme crunch)
    col = clamp((col - 0.5) * 1.85 + 0.5, 0.0, 1.0);
    float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = mix(vec3(l), col, 2.35) * vec3(1.12, 1.02, 0.88);
  } else if (lutId == 8) {
    // Red Rage (crimson shock tint)
    col = clamp((col - 0.5) * 1.38 + 0.5, 0.0, 1.0);
    col = vec3(min(1.0, col.r * 1.38 + 0.16), col.g * 0.62, col.b * 0.62);
  }
  return clamp(col, 0.0, 1.0);
}

void main() {
  vec2 uv = v_uv;

  // Slide / Zoom transition UV transforms
  if (u_transType == 6) {
    uv.x += (1.0 - u_transProg);
    if (uv.x > 1.0 || uv.x < 0.0) discard;
  } else if (u_transType == 7) {
    float z = mix(1.28, 1.0, u_transProg);
    uv = (uv - 0.5) / z + 0.5;
  }

  // 4-edge crop
  if (uv.x < u_crop.x || uv.x > (1.0 - u_crop.y) || uv.y < u_crop.z || uv.y > (1.0 - u_crop.w)) {
    discard;
  }

  // Wipe transitions
  if (u_transType == 4 && uv.x > u_transProg) discard;
  if (u_transType == 5 && (1.0 - uv.x) > u_transProg) discard;

  // Optional 5-tap directional shutter-angle motion blur (0 cost when u_blurVel == 0)
  vec4 texel;
  if (dot(u_blurVel, u_blurVel) > 1e-7) {
    texel =
      texture(u_tex, clamp(uv - u_blurVel * 1.0, 0.0, 1.0)) * 0.12 +
      texture(u_tex, clamp(uv - u_blurVel * 0.5, 0.0, 1.0)) * 0.22 +
      texture(u_tex, uv) * 0.32 +
      texture(u_tex, clamp(uv + u_blurVel * 0.5, 0.0, 1.0)) * 0.22 +
      texture(u_tex, clamp(uv + u_blurVel * 1.0, 0.0, 1.0)) * 0.12;
  } else {
    texel = texture(u_tex, uv);
  }
  vec3 col = texel.rgb;

  // Exposure
  col *= exp2(u_exposure);

  // Lift / Gamma / Gain (3-way color wheels)
  col = col + u_lift * (1.0 - col);
  col = pow(max(col, 0.0), 1.0 / max(vec3(0.25), 1.0 + u_gamma));
  col = col * (1.0 + u_gain);

  // Highlights & Shadows
  float luma0 = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col += u_shadows * 0.22 * (1.0 - smoothstep(0.0, 0.55, luma0));
  col += u_highlights * 0.22 * smoothstep(0.45, 1.0, luma0);

  // Temperature & Tint
  col.r += u_temperature * 0.14;
  col.b -= u_temperature * 0.14;
  col.g -= u_tint * 0.11;
  col.r += u_tint * 0.05;
  col.b += u_tint * 0.05;

  // Contrast
  col = (col - 0.5) * (1.0 + u_contrast * 0.65) + 0.5;

  // Saturation & Vibrance
  float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
  float maxC = max(col.r, max(col.g, col.b));
  float minC = min(col.r, min(col.g, col.b));
  float satAmt = maxC - minC;
  float vibBoost = u_vibrance * (1.0 - satAmt);
  col = mix(vec3(luma), col, max(0.0, 1.0 + u_saturation + vibBoost));

  // LUT preset or hardware 3D .cube LUT (1 trilinear fetch!)
  if (u_hasLut3d == 1) {
    col = texture(u_lut3d, clamp(col, 0.0, 1.0)).rgb;
  } else {
    col = applyLut(col, u_lut);
  }

  // Vignette
  if (u_vignette > 0.005) {
    float dist = length((v_uv - 0.5) * vec2(1.45, 1.0));
    float vig = smoothstep(0.98, 0.25, dist * (0.7 + u_vignette * 0.9));
    col *= mix(1.0, vig, u_vignette);
  }

  float alpha = texel.a * u_opacity;

  // Single-pass YCbCr Chroma Key + Spill Suppression
  if (u_chromaEnabled == 1) {
    vec2 pixCbCr = vec2(
      -0.168736 * col.r - 0.331264 * col.g + 0.500000 * col.b,
       0.500000 * col.r - 0.418688 * col.g - 0.081312 * col.b
    );
    vec2 keyCbCr = vec2(
      -0.168736 * u_chromaKeyRgb.r - 0.331264 * u_chromaKeyRgb.g + 0.500000 * u_chromaKeyRgb.b,
       0.500000 * u_chromaKeyRgb.r - 0.418688 * u_chromaKeyRgb.g - 0.081312 * u_chromaKeyRgb.b
    );
    float d = distance(pixCbCr, keyCbCr);
    float maskK = smoothstep(u_chromaSim, u_chromaSim + max(0.005, u_chromaSmooth), d);
    alpha *= maskK;
    // Despill removes green/blue fringe along semi-transparent edges
    if (u_chromaSpill > 0.01) {
      float spillFactor = (1.0 - smoothstep(u_chromaSim, u_chromaSim + 0.22, d)) * u_chromaSpill;
      float lumaK = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col = mix(col, vec3(lumaK), clamp(spillFactor, 0.0, 0.9));
    }
  }

  // Single-pass Feathered Shape / Polygon Mask
  if (u_maskShape > 0) {
    float mAlpha = 1.0;
    if (u_maskShape == 3) {
      mAlpha = texture(u_maskTex, clamp(v_uv, 0.0, 1.0)).a;
    } else {
      vec2 p = v_uv - 0.5;
      float dMask = 0.0;
      if (u_maskShape == 1) {
        vec2 q = abs(p) - vec2(u_maskRadius);
        dMask = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0);
      } else {
        dMask = length(p) - u_maskRadius;
      }
      float f = max(0.002, u_maskFeather);
      mAlpha = 1.0 - smoothstep(-f, f, dMask);
    }
    if (u_maskInvert == 1) mAlpha = 1.0 - mAlpha;
    alpha *= clamp(mAlpha, 0.0, 1.0);
  }

  // Optional AI Subject Cutout alpha matte
  if (u_hasMatte == 1) {
    float matte = texture(u_matteTex, clamp(uv, 0.0, 1.0)).r;
    alpha *= clamp(matte, 0.0, 1.0);
  }

  // Dissolve / Dip transitions
  if (u_transType == 1 || u_transType == 7) {
    alpha *= u_transProg;
  } else if (u_transType == 2) {
    col = mix(vec3(0.0), col, u_transProg);
  } else if (u_transType == 3) {
    col = mix(vec3(1.0), col, u_transProg);
  }

  outColor = vec4(clamp(col, 0.0, 1.0), clamp(alpha, 0.0, 1.0));
}
`;

const LUT_MAP: Record<LutPresetId, number> = {
  none: 0,
  'teal-orange': 1,
  'kodak-2383': 2,
  'fuji-eterna': 3,
  noir: 4,
  'warm-vintage': 5,
  'dramatic-bw': 6,
  'deep-fry': 7,
  'red-rage': 8,
  custom: 0,
};

function hexToRgb01(hex: string): [number, number, number] {
  const c = hex.replace('#', '');
  if (c.length !== 6) return [0, 0.694, 0.251];
  const n = parseInt(c, 16);
  if (Number.isNaN(n)) return [0, 0.694, 0.251];
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

function mergeAdjustmentGrade(base: ColorGrade, adj: ColorGrade): ColorGrade {
  return {
    exposure: base.exposure + adj.exposure,
    contrast: base.contrast + adj.contrast,
    saturation: base.saturation + adj.saturation,
    vibrance: base.vibrance + adj.vibrance,
    temperature: base.temperature + adj.temperature,
    tint: base.tint + adj.tint,
    highlights: base.highlights + adj.highlights,
    shadows: base.shadows + adj.shadows,
    vignette: Math.max(base.vignette, adj.vignette),
    lift: [base.lift[0] + adj.lift[0], base.lift[1] + adj.lift[1], base.lift[2] + adj.lift[2]],
    gamma: [base.gamma[0] + adj.gamma[0], base.gamma[1] + adj.gamma[1], base.gamma[2] + adj.gamma[2]],
    gain: [base.gain[0] + adj.gain[0], base.gain[1] + adj.gain[1], base.gain[2] + adj.gain[2]],
    lutId: adj.lutId !== 'none' ? adj.lutId : base.lutId,
    customLutPath: adj.customLutPath || base.customLutPath,
    customLutName: adj.customLutName || base.customLutName,
  };
}

function transitionCode(kind: string): number {
  switch (kind) {
    case 'cross-dissolve':
      return 1;
    case 'dip-black':
      return 2;
    case 'dip-white':
    case 'flash-white':
      return 3;
    case 'wipe-left':
      return 4;
    case 'wipe-right':
      return 5;
    case 'slide-left':
      return 6;
    case 'zoom':
      return 7;
    default:
      return 0;
  }
}

/**
 * Single-Pass WebGL2 Multi-Layer GPU Compositor tuned for AMD Vega 6 iGPU.
 * Preallocates 4 GPU texture slots (zero per-frame VRAM allocation) and renders
 * transforms, 3-way color grading, LUTs, transitions, and cached text/caption layers at 60 FPS.
 */
export class WebGLCompositor {
  private canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private layerTextures: WebGLTexture[] = [];
  private layerUploadKeys: string[] = [];
  private overlayTex: WebGLTexture | null = null;
  private lut3dTex: WebGLTexture | null = null;
  private maskTex: WebGLTexture | null = null;
  private matteTex: WebGLTexture | null = null;
  private maskCanvas: HTMLCanvasElement;
  private maskCtx: CanvasRenderingContext2D | null;
  private lastMaskSig = '';
  private lastMatteKey = '';
  private uploadedLutKey = '';
  private scopeCanvas: HTMLCanvasElement;
  private scopeCtx: CanvasRenderingContext2D | null;
  private overlayCanvas: HTMLCanvasElement;
  private overlayCtx: CanvasRenderingContext2D | null;
  private lastOverlaySignature = '';
  private uniforms: Record<string, WebGLUniformLocation | null> = {};
  private autoScaleFactor = 1.0;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.overlayCanvas = document.createElement('canvas');
    this.overlayCanvas.width = 1280;
    this.overlayCanvas.height = 720;
    this.overlayCtx = this.overlayCanvas.getContext('2d');
    this.maskCanvas = document.createElement('canvas');
    this.maskCanvas.width = 320;
    this.maskCanvas.height = 180;
    this.maskCtx = this.maskCanvas.getContext('2d');
    this.scopeCanvas = document.createElement('canvas');
    this.scopeCanvas.width = SCOPE_W;
    this.scopeCanvas.height = SCOPE_H;
    this.scopeCtx = this.scopeCanvas.getContext('2d', { willReadFrequently: true });
    this.initWebGL();
  }

  private initWebGL() {
    const gl = this.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
    });
    if (!gl) return;
    this.gl = gl;

    const vs = this.compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const fs = this.compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    if (!vs || !fs) return;

    const prog = gl.createProgram()!;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      console.error('WebGL2 link error:', gl.getProgramInfoLog(prog));
      return;
    }
    this.program = prog;
    gl.deleteShader(vs);
    gl.deleteShader(fs);

    // Full-quad geometry
    const quad = new Float32Array([
      -1, -1, 0, 1,
       1, -1, 1, 1,
      -1,  1, 0, 0,
       1,  1, 1, 0,
    ]);
    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);
    const vbo = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
    gl.bindVertexArray(null);
    this.vao = vao;

    // Preallocate reusable GPU texture pool (zero per-frame alloc)
    for (let i = 0; i < 4; i++) {
      this.layerTextures.push(this.createTexture(gl));
      this.layerUploadKeys.push('');
    }
    this.overlayTex = this.createTexture(gl);
    this.maskTex = this.createTexture(gl);
    this.matteTex = this.createTexture(gl);

    // Seed 1x1 white pixels on mask/matte slots
    gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    gl.bindTexture(gl.TEXTURE_2D, this.matteTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));

    // Preallocate 1x1x1 dummy 3D LUT texture on unit 1
    const lutTex = gl.createTexture()!;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, lutTex);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA, 1, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    this.lut3dTex = lutTex;
    gl.activeTexture(gl.TEXTURE0);

    const names = [
      'u_mvp', 'u_blurVel',
      'u_tex', 'u_lut3d', 'u_hasLut3d', 'u_maskTex', 'u_matteTex', 'u_hasMatte',
      'u_crop', 'u_opacity',
      'u_chromaEnabled', 'u_chromaKeyRgb', 'u_chromaSim', 'u_chromaSmooth', 'u_chromaSpill',
      'u_maskShape', 'u_maskRadius', 'u_maskFeather', 'u_maskInvert',
      'u_exposure', 'u_contrast', 'u_saturation', 'u_vibrance',
      'u_temperature', 'u_tint', 'u_highlights', 'u_shadows', 'u_vignette',
      'u_lift', 'u_gamma', 'u_gain', 'u_lut',
      'u_transType', 'u_transProg',
    ];
    for (const n of names) {
      this.uniforms[n] = gl.getUniformLocation(prog, n);
    }

    gl.enable(gl.BLEND);
  }

  private createTexture(gl: WebGL2RenderingContext): WebGLTexture {
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    return tex;
  }

  private compileShader(
    gl: WebGL2RenderingContext,
    type: number,
    src: string
  ): WebGLShader | null {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      console.error('Shader error:', gl.getShaderInfoLog(s));
      gl.deleteShader(s);
      return null;
    }
    return s;
  }

  private applyBlendMode(gl: WebGL2RenderingContext, mode: BlendMode) {
    switch (mode) {
      case 'multiply':
        gl.blendFuncSeparate(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        break;
      case 'screen':
        gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_COLOR, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        break;
      case 'add':
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        break;
      default:
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        break;
    }
  }

  /**
   * Adjusts backing store resolution cleanly (supports Auto adaptive scaling for Vega 6).
   */
  resizeForPreview(
    projectWidth: number,
    projectHeight: number,
    previewScale: PreviewScale,
    isPlaying: boolean,
    lastFrameMs: number
  ) {
    let scale = 1.0;
    if (previewScale === 'half') scale = 0.5;
    else if (previewScale === 'quarter') scale = 0.25;
    else if (previewScale === 'auto') {
      if (isPlaying) {
        if (lastFrameMs > 22) this.autoScaleFactor = Math.max(0.35, this.autoScaleFactor - 0.1);
        else if (lastFrameMs < 11) this.autoScaleFactor = Math.min(0.75, this.autoScaleFactor + 0.05);
        scale = this.autoScaleFactor;
      } else {
        scale = 1.0;
      }
    }

    // Cap max dimension cleanly while preserving exact aspect ratio (works for 16:9, 9:16, 4:5, 1:1!)
    const pw = projectWidth || 1920;
    const ph = projectHeight || 1080;
    const maxDim = Math.max(pw, ph);
    const cap = maxDim > 1920 ? 1920 / maxDim : 1.0;
    const baseW = pw * cap;
    const baseH = ph * cap;
    const targetW = Math.max(180, Math.round((baseW * scale) / 2) * 2);
    const targetH = Math.max(180, Math.round((baseH * scale) / 2) * 2);

    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }

    // Keep 2D text/caption overlay canvas matched to sequence orientation
    const desiredOw = ph > pw ? 720 : pw === ph ? 1080 : 1280;
    const desiredOh = ph > pw ? 1280 : pw === ph ? 1080 : 720;
    if (this.overlayCanvas.width !== desiredOw || this.overlayCanvas.height !== desiredOh) {
      this.overlayCanvas.width = desiredOw;
      this.overlayCanvas.height = desiredOh;
      this.lastOverlaySignature = '';
    }
  }

  render(
    layers: RenderLayer[],
    activeAdjustments: TimelineClip[],
    activeTextClips: { clip: TimelineClip; localTimeSec: number }[],
    activeCaptions: CaptionCue[],
    projectWidth: number,
    projectHeight: number,
    currentTimeSec = 0,
    captionStyle: CaptionStyleConfig = defaultCaptionStyle('clean-auto'),
    backgroundFill: BackgroundFillMode = 'black',
    activeGraphics: { clip: TimelineClip; localTimeSec: number }[] = []
  ) {
    const gl = this.gl;
    if (!gl || !this.program || !this.vao) return;

    gl.disable(gl.SCISSOR_TEST);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0.039, 0.047, 0.063, 1.0); // #0A0C10 studio black
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    const canvasAspect = (projectWidth || 16) / Math.max(1, projectHeight || 9);
    gl.uniform1i(this.uniforms.u_tex, 0);
    gl.uniform1i(this.uniforms.u_lut3d, 1);
    gl.uniform1i(this.uniforms.u_maskTex, 2);
    gl.uniform1i(this.uniforms.u_matteTex, 3);

    // Composite video, image & 3D-model layers bottom-to-top
    for (let i = 0; i < layers.length; i++) {
      const { clip, source, matteSource, localTimeSec, audioReactiveDelta } = layers[i];
      const sw =
        source instanceof HTMLVideoElement
          ? source.videoWidth
          : source instanceof HTMLImageElement
            ? source.naturalWidth
            : source.width;
      const sh =
        source instanceof HTMLVideoElement
          ? source.videoHeight
          : source instanceof HTMLImageElement
            ? source.naturalHeight
            : source.height;
      if (sw === 0 || sh === 0) continue;

      const slotIdx = i % this.layerTextures.length;
      const tex = this.layerTextures[slotIdx];
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);

      // Zero-redundancy GPU texture upload cache:
      // Static HTMLImageElements upload ONCE; paused videos upload only when currentTime advances!
      const uploadKey =
        source instanceof HTMLImageElement
          ? `img:${source.src}:${sw}x${sh}`
          : source instanceof HTMLVideoElement
            ? `vid:${source.src}:${Math.round(source.currentTime * 1000)}:${sw}x${sh}`
            : `cvs:${clip.id}:${Math.round(localTimeSec * 1000)}:${sw}x${sh}:${Date.now()}`;
      if (this.layerUploadKeys[slotIdx] !== uploadKey) {
        try {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
          this.layerUploadKeys[slotIdx] = uploadKey;
        } catch {
          continue;
        }
      }

      const ar = audioReactiveDelta;
      // Evaluate keyframed transform values + smooth or impact-burst comedic camera shake
      const shakeAmt = Math.max(0, Math.min(1, (clip.transform.shake ?? 0) + (ar?.shake ?? 0)));
      let shakeDx = 0;
      let shakeDy = 0;
      if (shakeAmt > 0.005) {
        if (clip.transform.shakeMode === 'impact-burst') {
          const lt = Math.max(0, localTimeSec);
          const env = Math.exp(-lt * 11.5);
          shakeDx = env * Math.sin(lt * 118) * Math.cos(lt * 79) * shakeAmt * 0.072;
          shakeDy = env * Math.cos(lt * 131) * Math.sin(lt * 83) * shakeAmt * 0.072;
        } else {
          shakeDx = Math.sin(localTimeSec * 47) * Math.cos(localTimeSec * 29) * shakeAmt * 0.044;
          shakeDy = Math.cos(localTimeSec * 53) * Math.sin(localTimeSec * 31) * shakeAmt * 0.044;
        }
      }
      const txBase = evaluateKeyframedValue(clip, 'x', localTimeSec) + shakeDx;
      const tyBase = evaluateKeyframedValue(clip, 'y', localTimeSec) + shakeDy;
      const tzBase = evaluateKeyframedValue(clip, 'z', localTimeSec) + (ar?.z ?? 0);
      const scBase = evaluateKeyframedValue(clip, 'scale', localTimeSec) * (1 + (ar?.scale ?? 0));
      let tx = txBase;
      let ty = tyBase;
      let sc = scBase;
      const kb = clip.kenBurns;
      if (kb && kb.enabled !== false) {
        const rawP = Math.max(0, Math.min(1, localTimeSec / Math.max(1e-4, clip.durationSec)));
        let p = rawP;
        if (kb.easing === 'easeOut') p = 1 - Math.pow(1 - rawP, 3);
        else if (kb.easing === 'easeInOut') p = 3 * rawP * rawP - 2 * rawP * rawP * rawP;
        else if (kb.easing === 'easeOutBack') p = 1 + 2.70158 * Math.pow(rawP - 1, 3) + 1.70158 * Math.pow(rawP - 1, 2);
        const kbScale = (kb.startScale ?? 1) + ((kb.endScale ?? 1.05) - (kb.startScale ?? 1)) * p;
        const kbX = (kb.startPanX ?? 0) + (kb.panX ?? 0) * p;
        const kbY = (kb.startPanY ?? 0) + (kb.panY ?? 0) * p;
        sc *= Math.max(0.05, kbScale);
        tx += kbX;
        ty += kbY;
      }
      const rotZDeg = evaluateKeyframedValue(clip, 'rotation', localTimeSec);
      const rotXDeg = evaluateKeyframedValue(clip, 'rotX', localTimeSec);
      const rotYDeg = evaluateKeyframedValue(clip, 'rotY', localTimeSec) + (ar?.rotY ?? 0);
      const fovDeg = clip.transform.perspectiveFov ?? DEFAULT_FOV_DEG;
      const op = evaluateKeyframedValue(clip, 'opacity', localTimeSec);
      const mediaAspect = sw / Math.max(1, sh);

      // Compute shutter-angle directional motion blur velocity from finite-difference keyframes
      const mbStrength = Math.max(0, Math.min(1, clip.transform.motionBlur ?? 0));
      let blurVx = 0;
      let blurVy = 0;
      if (mbStrength > 0.01) {
        const dt = 1 / 60;
        const prevT = Math.max(0, localTimeSec - dt);
        const vx = evaluateKeyframedValue(clip, 'x', localTimeSec) - evaluateKeyframedValue(clip, 'x', prevT);
        const vy = evaluateKeyframedValue(clip, 'y', localTimeSec) - evaluateKeyframedValue(clip, 'y', prevT);
        const vRotY = (evaluateKeyframedValue(clip, 'rotY', localTimeSec) - evaluateKeyframedValue(clip, 'rotY', prevT)) * 0.004;
        const vRotX = (evaluateKeyframedValue(clip, 'rotX', localTimeSec) - evaluateKeyframedValue(clip, 'rotX', prevT)) * 0.004;
        const vScale = (evaluateKeyframedValue(clip, 'scale', localTimeSec) - evaluateKeyframedValue(clip, 'scale', prevT)) * 0.35;
        blurVx = Math.max(-0.08, Math.min(0.08, (vx + vRotY + vScale) * mbStrength * 1.8));
        blurVy = Math.max(-0.08, Math.min(0.08, (vy + vRotX) * mbStrength * 1.8));
      }

      // Hardware Scissor Test for per-clip `viewportMask` (0% shader overhead, pixel-exact split-screen containment!)
      const vm = clip.transform.viewportMask;
      if (vm && vm.w > 0.005 && vm.h > 0.005) {
        const sx = Math.max(0, Math.round(vm.x * this.canvas.width));
        const swPx = Math.max(1, Math.round(vm.w * this.canvas.width));
        const shPx = Math.max(1, Math.round(vm.h * this.canvas.height));
        const sy = Math.max(0, Math.round(this.canvas.height - (vm.y + vm.h) * this.canvas.height));
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(sx, sy, swPx, shPx);
      } else {
        gl.disable(gl.SCISSOR_TEST);
      }

      // Ambient blurred/dimmed cover fill behind mismatched aspect clips (e.g. 16:9 inside 9:16 Shorts)
      if (i === 0 && backgroundFill === 'blur' && Math.abs(mediaAspect - canvasAspect) > 0.08) {
        const coverScale = Math.max(mediaAspect / canvasAspect, canvasAspect / mediaAspect) * 1.08;
        gl.disable(gl.CULL_FACE);
        this.applyBlendMode(gl, 'normal');
        const bgMvp = build25DLayerMvp({
          tx: 0,
          ty: 0,
          tz: 0,
          scale: coverScale,
          rotXDeg: 0,
          rotYDeg: 0,
          rotZDeg: 0,
          fovDeg: DEFAULT_FOV_DEG,
          canvasAspect,
          mediaAspect,
        });
        gl.uniformMatrix4fv(this.uniforms.u_mvp, false, bgMvp);
        gl.uniform2f(this.uniforms.u_blurVel, 0, 0);
        gl.uniform1i(this.uniforms.u_hasMatte, 0);
        gl.uniform4f(this.uniforms.u_crop, 0, 0, 0, 0);
        gl.uniform1f(this.uniforms.u_opacity, 0.45);
        this.bindColorUniforms(gl, { ...clip.color, exposure: clip.color.exposure - 0.35, vignette: Math.max(0.55, clip.color.vignette) });
        this.bindChromaAndMaskUniforms(gl, undefined, undefined, localTimeSec);
        gl.uniform1i(this.uniforms.u_transType, 0);
        gl.uniform1f(this.uniforms.u_transProg, 1.0);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }

      // 3D models already apply 3D camera/transform inside ThreeSceneRenderer, so composite full-frame
      const mvp =
        clip.kind === 'model3d'
          ? buildIdentityMvp()
          : build25DLayerMvp({
              tx,
              ty,
              tz: tzBase,
              scale: sc,
              rotXDeg,
              rotYDeg,
              rotZDeg,
              fovDeg,
              canvasAspect,
              mediaAspect,
            });

      if (clip.kind !== 'model3d' && clip.transform.backfaceCull) {
        gl.enable(gl.CULL_FACE);
        gl.cullFace(gl.BACK);
      } else {
        gl.disable(gl.CULL_FACE);
      }

      this.applyBlendMode(gl, clip.transform.blendMode);
      gl.uniformMatrix4fv(this.uniforms.u_mvp, false, mvp);
      gl.uniform2f(this.uniforms.u_blurVel, blurVx, blurVy);
      gl.uniform4f(
        this.uniforms.u_crop,
        clip.transform.cropLeft,
        clip.transform.cropRight,
        clip.transform.cropTop,
        clip.transform.cropBottom
      );
      gl.uniform1f(this.uniforms.u_opacity, op);

      // Optional AI Subject Cutout alpha matte upload
      if (matteSource && this.matteTex) {
        const mKey =
          matteSource instanceof HTMLVideoElement
            ? `mv:${matteSource.src}:${Math.round(matteSource.currentTime * 1000)}`
            : `mi:${matteSource.src}`;
        gl.activeTexture(gl.TEXTURE3);
        gl.bindTexture(gl.TEXTURE_2D, this.matteTex);
        if (this.lastMatteKey !== mKey) {
          try {
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, matteSource);
            this.lastMatteKey = mKey;
          } catch {
            // fallback
          }
        }
        gl.activeTexture(gl.TEXTURE0);
        gl.uniform1i(this.uniforms.u_hasMatte, 1);
      } else {
        gl.uniform1i(this.uniforms.u_hasMatte, 0);
      }

      // Merge any active Adjustment Layer color grades on top of this clip in a single pass!
      let effectiveColor = ar?.exposure
        ? { ...clip.color, exposure: clip.color.exposure + ar.exposure }
        : clip.color;
      for (const adj of activeAdjustments) {
        effectiveColor = mergeAdjustmentGrade(effectiveColor, adj.color);
      }
      this.bindColorUniforms(gl, effectiveColor);
      this.bindChromaAndMaskUniforms(gl, clip.chromaKey, clip.mask, localTimeSec);

      // Evaluate in/out transitions (keep outgoing clip opaque under same-track overlapping cross-dissolve so V1 never bleeds through!)
      const hasSameTrackNextOverlap = layers.some(
        (other, oi) =>
          oi > i &&
          other.clip.trackId === clip.trackId &&
          (other.clip.transitionIn?.kind === 'cross-dissolve' || clip.transitionOut?.kind === 'cross-dissolve')
      );
      let transType = 0;
      let transProg = 1.0;
      if (clip.transitionIn && localTimeSec < clip.transitionIn.durationSec) {
        transType = transitionCode(clip.transitionIn.kind);
        transProg = Math.max(0, Math.min(1, localTimeSec / Math.max(0.01, clip.transitionIn.durationSec)));
      } else if (
        clip.transitionOut &&
        !hasSameTrackNextOverlap &&
        clip.durationSec - localTimeSec < clip.transitionOut.durationSec
      ) {
        transType = transitionCode(clip.transitionOut.kind);
        transProg = Math.max(
          0,
          Math.min(1, (clip.durationSec - localTimeSec) / Math.max(0.01, clip.transitionOut.durationSec))
        );
      }
      gl.uniform1i(this.uniforms.u_transType, transType);
      gl.uniform1f(this.uniforms.u_transProg, transProg);

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.CULL_FACE);

    // Composite Native Graphics + Text Clips + Word-Level Viral Captions (dirty-flagged offscreen 2D canvas -> single GPU quad)
    if (activeGraphics.length > 0 || activeTextClips.length > 0 || activeCaptions.length > 0) {
      this.renderTextOverlay(
        gl,
        activeTextClips,
        activeCaptions,
        canvasAspect,
        currentTimeSec,
        captionStyle,
        activeGraphics
      );
    }

    gl.bindVertexArray(null);
  }

  private bindColorUniforms(gl: WebGL2RenderingContext, c: ColorGrade) {
    gl.uniform1f(this.uniforms.u_exposure, c.exposure);
    gl.uniform1f(this.uniforms.u_contrast, c.contrast);
    gl.uniform1f(this.uniforms.u_saturation, c.saturation);
    gl.uniform1f(this.uniforms.u_vibrance, c.vibrance);
    gl.uniform1f(this.uniforms.u_temperature, c.temperature);
    gl.uniform1f(this.uniforms.u_tint, c.tint);
    gl.uniform1f(this.uniforms.u_highlights, c.highlights);
    gl.uniform1f(this.uniforms.u_shadows, c.shadows);
    gl.uniform1f(this.uniforms.u_vignette, c.vignette);
    gl.uniform3fv(this.uniforms.u_lift, c.lift);
    gl.uniform3fv(this.uniforms.u_gamma, c.gamma);
    gl.uniform3fv(this.uniforms.u_gain, c.gain);
    gl.uniform1i(this.uniforms.u_lut, LUT_MAP[c.lutId] ?? 0);

    const parsedLut = c.customLutPath ? getCachedCubeLut(c.customLutPath) : null;
    if (parsedLut && this.lut3dTex) {
      if (this.uploadedLutKey !== c.customLutPath) {
        this.uploadedLutKey = c.customLutPath!;
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_3D, this.lut3dTex);
        gl.texImage3D(
          gl.TEXTURE_3D,
          0,
          gl.RGBA,
          parsedLut.size,
          parsedLut.size,
          parsedLut.size,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          parsedLut.data
        );
        gl.activeTexture(gl.TEXTURE0);
      }
      gl.uniform1i(this.uniforms.u_hasLut3d, 1);
    } else {
      gl.uniform1i(this.uniforms.u_hasLut3d, 0);
    }
  }

  private bindChromaAndMaskUniforms(
    gl: WebGL2RenderingContext,
    chroma?: ChromaKeyConfig,
    mask?: MaskConfig,
    localTimeSec = 0
  ) {
    if (chroma?.enabled) {
      const rgb = hexToRgb01(chroma.color);
      gl.uniform1i(this.uniforms.u_chromaEnabled, 1);
      gl.uniform3f(this.uniforms.u_chromaKeyRgb, rgb[0], rgb[1], rgb[2]);
      gl.uniform1f(this.uniforms.u_chromaSim, chroma.similarity);
      gl.uniform1f(this.uniforms.u_chromaSmooth, chroma.smoothness);
      gl.uniform1f(this.uniforms.u_chromaSpill, chroma.spill);
    } else {
      gl.uniform1i(this.uniforms.u_chromaEnabled, 0);
    }

    const shapeCode =
      mask?.shape === 'rect'
        ? 1
        : mask?.shape === 'ellipse'
          ? 2
          : mask?.shape === 'polygon' && (mask.points?.length ?? 0) >= 3
            ? 3
            : 0;
    gl.uniform1i(this.uniforms.u_maskShape, shapeCode);
    if (shapeCode > 0 && mask) {
      gl.uniform1f(this.uniforms.u_maskRadius, mask.radius);
      gl.uniform1f(this.uniforms.u_maskFeather, mask.feather);
      gl.uniform1i(this.uniforms.u_maskInvert, mask.invert ? 1 : 0);

      if (shapeCode === 3 && mask.points && this.maskCtx && this.maskTex) {
        // Interpolate optional motion-tracked mask offset at localTimeSec
        let dx = 0;
        let dy = 0;
        const offs = mask.trackOffsets;
        if (offs && offs.length > 0) {
          if (localTimeSec <= offs[0].timeOffsetSec) {
            dx = offs[0].dx;
            dy = offs[0].dy;
          } else if (localTimeSec >= offs[offs.length - 1].timeOffsetSec) {
            dx = offs[offs.length - 1].dx;
            dy = offs[offs.length - 1].dy;
          } else {
            for (let k = 0; k < offs.length - 1; k++) {
              if (localTimeSec >= offs[k].timeOffsetSec && localTimeSec <= offs[k + 1].timeOffsetSec) {
                const span = Math.max(1e-5, offs[k + 1].timeOffsetSec - offs[k].timeOffsetSec);
                const t = (localTimeSec - offs[k].timeOffsetSec) / span;
                dx = offs[k].dx + (offs[k + 1].dx - offs[k].dx) * t;
                dy = offs[k].dy + (offs[k + 1].dy - offs[k].dy) * t;
                break;
              }
            }
          }
        }
        const sig = `${mask.feather.toFixed(3)}:${dx.toFixed(3)}:${dy.toFixed(3)}:${mask.points
          .map((p) => `${p.x.toFixed(3)},${p.y.toFixed(3)},${(p.cx1 ?? -1).toFixed(2)},${(p.cx2 ?? -1).toFixed(2)}`)
          .join(';')}`;
        if (this.lastMaskSig !== sig) {
          this.lastMaskSig = sig;
          const mw = this.maskCanvas.width;
          const mh = this.maskCanvas.height;
          const mctx = this.maskCtx;
          mctx.clearRect(0, 0, mw, mh);
          mctx.save();
          const blurPx = Math.round(mask.feather * Math.min(mw, mh) * 0.45);
          mctx.filter = blurPx > 0 ? `blur(${blurPx}px)` : 'none';
          mctx.fillStyle = '#FFFFFF';
          mctx.beginPath();
          const pts = mask.points;
          mctx.moveTo((pts[0].x + dx) * mw, (pts[0].y + dy) * mh);
          for (let j = 1; j < pts.length; j++) {
            const prev = pts[j - 1];
            const cur = pts[j];
            if (
              prev.cx2 !== undefined &&
              prev.cy2 !== undefined &&
              cur.cx1 !== undefined &&
              cur.cy1 !== undefined
            ) {
              mctx.bezierCurveTo(
                (prev.cx2 + dx) * mw,
                (prev.cy2 + dy) * mh,
                (cur.cx1 + dx) * mw,
                (cur.cy1 + dy) * mh,
                (cur.x + dx) * mw,
                (cur.y + dy) * mh
              );
            } else {
              mctx.lineTo((cur.x + dx) * mw, (cur.y + dy) * mh);
            }
          }
          const last = pts[pts.length - 1];
          const first = pts[0];
          if (
            last.cx2 !== undefined &&
            last.cy2 !== undefined &&
            first.cx1 !== undefined &&
            first.cy1 !== undefined
          ) {
            mctx.bezierCurveTo(
              (last.cx2 + dx) * mw,
              (last.cy2 + dy) * mh,
              (first.cx1 + dx) * mw,
              (first.cy1 + dy) * mh,
              (first.x + dx) * mw,
              (first.y + dy) * mh
            );
          } else {
            mctx.closePath();
          }
          mctx.fill();
          mctx.restore();

          gl.activeTexture(gl.TEXTURE2);
          gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.maskCanvas);
          gl.activeTexture(gl.TEXTURE0);
        }
      }
    }
  }

  /**
   * Downsamples the rendered WebGL2 viewport to a tiny 96x54 buffer (20 KB) for live Color Scopes.
   * Called at <= 12 Hz ONLY when Color Scopes are visible -> < 0.3 ms overhead, zero RAM bloat.
   */
  captureScopeSample(): ScopeSample | null {
    const sctx = this.scopeCtx;
    if (!sctx || this.canvas.width === 0 || this.canvas.height === 0) return null;
    try {
      sctx.drawImage(this.canvas, 0, 0, SCOPE_W, SCOPE_H);
      const img = sctx.getImageData(0, 0, SCOPE_W, SCOPE_H);
      return { width: SCOPE_W, height: SCOPE_H, rgba: new Uint8Array(img.data.buffer) };
    } catch {
      return null;
    }
  }

  private renderTextOverlay(
    gl: WebGL2RenderingContext,
    activeTextClips: { clip: TimelineClip; localTimeSec: number }[],
    activeCaptions: CaptionCue[],
    canvasAspect: number,
    currentTimeSec: number,
    captionStyle: CaptionStyleConfig,
    activeGraphics: { clip: TimelineClip; localTimeSec: number }[] = []
  ) {
    const ctx = this.overlayCtx;
    if (!ctx || !this.overlayTex) return;

    const easeOutCubic = (p: number) => 1 - Math.pow(1 - Math.max(0, Math.min(1, p)), 3);
    const easeOutBack = (p: number) => {
      const c1 = 1.70158;
      const c3 = c1 + 1;
      const t = Math.max(0, Math.min(1, p));
      return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
    };

    const computeTextMotion = (clip: TimelineClip, localTimeSec: number) => {
      const st = clip.text!;
      const dur = Math.max(0.1, clip.durationSec);
      const animD = Math.max(0.1, Math.min(dur * 0.48, st.animationDurationSec ?? 0.55));
      const inAnim = st.animationIn ?? 'none';
      const outAnim = st.animationOut ?? 'none';

      let alpha = evaluateKeyframedValue(clip, 'opacity', localTimeSec);
      let dx = 0;
      let dy = 0;
      let scale = 1;
      let extraTracking = 0;
      let revealRatio = 1;
      let animating = false;

      // Clip transition fallback alpha if user set FX transitions on text clip
      if (clip.transitionIn && localTimeSec < clip.transitionIn.durationSec) {
        alpha *= Math.max(0, localTimeSec / Math.max(0.01, clip.transitionIn.durationSec));
        animating = true;
      } else if (
        clip.transitionOut &&
        dur - localTimeSec < clip.transitionOut.durationSec
      ) {
        alpha *= Math.max(0, (dur - localTimeSec) / Math.max(0.01, clip.transitionOut.durationSec));
        animating = true;
      }

      // In Animation
      if (inAnim !== 'none' && localTimeSec < animD) {
        animating = true;
        const rawP = Math.max(0, Math.min(1, localTimeSec / animD));
        const ep = easeOutCubic(rawP);
        switch (inAnim) {
          case 'fade':
            alpha *= ep;
            break;
          case 'slide-up':
            dy += 68 * (1 - ep);
            alpha *= ep;
            break;
          case 'slide-down':
            dy -= 68 * (1 - ep);
            alpha *= ep;
            break;
          case 'slide-left':
            dx += 96 * (1 - ep);
            alpha *= ep;
            break;
          case 'slide-right':
            dx -= 96 * (1 - ep);
            alpha *= ep;
            break;
          case 'pop':
            scale *= Math.max(0.05, 0.45 + 0.55 * easeOutBack(rawP));
            alpha *= Math.min(1, rawP * 3);
            break;
          case 'zoom-in':
            scale *= 0.72 + 0.28 * ep;
            alpha *= ep;
            break;
          case 'typewriter':
            revealRatio = Math.max(0.02, rawP);
            break;
          case 'cinematic-reveal':
            extraTracking += 14 * (1 - ep);
            dy += 14 * (1 - ep);
            alpha *= ep;
            break;
        }
      }

      // Out Animation
      const rem = dur - localTimeSec;
      if (outAnim !== 'none' && rem < animD) {
        animating = true;
        const rawP = Math.max(0, Math.min(1, rem / animD));
        const ep = easeOutCubic(rawP);
        switch (outAnim) {
          case 'fade':
            alpha *= ep;
            break;
          case 'slide-up':
            dy -= 68 * (1 - ep);
            alpha *= ep;
            break;
          case 'slide-down':
            dy += 68 * (1 - ep);
            alpha *= ep;
            break;
          case 'slide-left':
            dx -= 96 * (1 - ep);
            alpha *= ep;
            break;
          case 'slide-right':
            dx += 96 * (1 - ep);
            alpha *= ep;
            break;
          case 'pop':
            scale *= 0.6 + 0.4 * ep;
            alpha *= ep;
            break;
          case 'zoom-in':
            scale *= 1 + 0.24 * (1 - ep);
            alpha *= ep;
            break;
          case 'typewriter':
            revealRatio = Math.min(revealRatio, Math.max(0.02, rawP));
            break;
          case 'cinematic-reveal':
            extraTracking += 14 * (1 - ep);
            alpha *= ep;
            break;
        }
      }

      return { alpha, dx, dy, scale, extraTracking, revealRatio, animating };
    };

    // Dirty-check signature: quantizes active animations & motion-tracked keyframes cleanly while caching static frames 100%
    const sig = JSON.stringify({
      g: activeGraphics.map(({ clip, localTimeSec }) => {
        const popAnim = clip.graphic?.template === 'pill-badge' && clip.graphic.pill?.popInAnim !== false;
        const popActive = popAnim && localTimeSec < 0.32;
        const kx = Math.round(evaluateKeyframedValue(clip, 'x', localTimeSec) * 2000);
        const ky = Math.round(evaluateKeyframedValue(clip, 'y', localTimeSec) * 2000);
        const ks = Math.round(evaluateKeyframedValue(clip, 'scale', localTimeSec) * 1000);
        const ko = Math.round(evaluateKeyframedValue(clip, 'opacity', localTimeSec) * 100);
        return [
          clip.id,
          clip.graphic,
          kx,
          ky,
          ks,
          ko,
          popActive ? Math.round(localTimeSec * 60) : -1,
        ];
      }),
      t: activeTextClips.map(({ clip, localTimeSec }) => {
        if (!clip.text) return [clip.id];
        const m = computeTextMotion(clip, localTimeSec);
        const kx = Math.round(evaluateKeyframedValue(clip, 'x', localTimeSec) * 2000);
        const ky = Math.round(evaluateKeyframedValue(clip, 'y', localTimeSec) * 2000);
        const ks = Math.round(evaluateKeyframedValue(clip, 'scale', localTimeSec) * 1000);
        return [
          clip.id,
          clip.text,
          kx,
          ky,
          ks,
          m.animating ? Math.round(localTimeSec * 60) : -1,
          Math.round(m.alpha * 100),
        ];
      }),
      c: activeCaptions.map((c) => {
        const words = c.words && c.words.length > 0 ? c.words : null;
        const activeIdx = words
          ? words.findIndex((w, i) => {
              const end = i + 1 < words.length ? Math.max(w.endSec, words[i + 1].startSec) : c.endSec;
              return currentTimeSec >= w.startSec && currentTimeSec <= end;
            })
          : Math.floor(((currentTimeSec - c.startSec) / Math.max(0.05, c.endSec - c.startSec)) * Math.max(1, c.text.split(/\s+/).length));
        return [c.id, c.text, activeIdx, captionStyle.preset, captionStyle.yPosition, captionStyle.highlightColor];
      }),
    });

    const ow = this.overlayCanvas.width;
    const oh = this.overlayCanvas.height;

    if (sig !== this.lastOverlaySignature) {
      this.lastOverlaySignature = sig;
      ctx.clearRect(0, 0, ow, oh);

      // 0. Render Native Declarative Graphics (seam-divider, freeze-callout, pill-badge)
      for (const { clip, localTimeSec } of activeGraphics) {
        const g = clip.graphic;
        if (!g) continue;
        const baseAlpha = evaluateKeyframedValue(clip, 'opacity', localTimeSec);
        if (baseAlpha <= 0.005) continue;
        const scaleK = ow / 1080;

        if (g.template === 'seam-divider' && g.divider) {
          const d = g.divider;
          const isVert = d.orientation === 'vertical';
          const thickness = Math.max(1, (d.heightPx ?? 4) * scaleK);
          const shadow = (d.shadowPx ?? 4) * scaleK;
          ctx.save();
          ctx.globalAlpha = baseAlpha;
          ctx.fillStyle = d.color || '#FACC15';
          if (shadow > 0.2) {
            ctx.shadowColor = 'rgba(0,0,0,0.8)';
            ctx.shadowBlur = shadow * 2;
          }
          if (isVert) {
            ctx.fillRect(d.position * ow - thickness / 2, 0, thickness, oh);
          } else {
            ctx.fillRect(0, d.position * oh - thickness / 2, ow, thickness);
          }
          ctx.restore();
        } else if (g.template === 'freeze-callout' && g.callout) {
          const co = g.callout;
          const pr = co.panelRect;
          const px0 = pr ? pr.x * ow : 0;
          const py0 = pr ? pr.y * oh : 0;
          const pw = pr ? pr.w * ow : ow;
          const ph = pr ? pr.h * oh : oh;
          const mx = (nx: number) => px0 + nx * pw;
          const my = (ny: number) => py0 + ny * ph;

          ctx.save();
          ctx.globalAlpha = baseAlpha;
          if (pr) {
            ctx.beginPath();
            ctx.rect(px0, py0, pw, ph);
            ctx.clip();
          }

          if (co.spotlight) {
            const sp = co.spotlight;
            const ecx = mx(sp.cx);
            const ecy = my(sp.cy);
            const erx = Math.max(12, sp.rx * pw);
            const ery = Math.max(12, sp.ry * ph);

            if ((sp.dimAlpha ?? 0.58) > 0.01) {
              ctx.save();
              ctx.fillStyle = `rgba(4, 6, 12, ${Math.min(0.92, Math.max(0, sp.dimAlpha ?? 0.58))})`;
              ctx.beginPath();
              ctx.rect(px0, py0, pw, ph);
              ctx.ellipse(ecx, ecy, erx, ery, 0, 0, Math.PI * 2, true);
              ctx.fill('evenodd');
              ctx.restore();
            }

            if (co.ring) {
              const rw = Math.max(2, (co.ring.widthPx ?? 8) * scaleK);
              ctx.save();
              if (co.ring.glowColor) {
                ctx.shadowColor = co.ring.glowColor;
                ctx.shadowBlur = 18 * scaleK;
              }
              ctx.strokeStyle = '#0A0C12';
              ctx.lineWidth = rw + 5 * scaleK;
              ctx.beginPath();
              ctx.ellipse(ecx, ecy, erx, ery, 0, 0, Math.PI * 2);
              ctx.stroke();

              ctx.strokeStyle = co.ring.color || '#FACC15';
              ctx.lineWidth = rw;
              ctx.beginPath();
              ctx.ellipse(ecx, ecy, erx, ery, 0, 0, Math.PI * 2);
              ctx.stroke();
              ctx.restore();
            }
          }

          if (co.arrow) {
            const ax = mx(co.arrow.from[0]);
            const ay = my(co.arrow.from[1]);
            const bx = mx(co.arrow.to[0]);
            const by = my(co.arrow.to[1]);
            const dx = bx - ax;
            const dy = by - ay;
            const len = Math.max(1, Math.hypot(dx, dy));
            const ux = dx / len;
            const uy = dy / len;
            const aw = Math.max(4, (co.arrow.widthPx ?? 10) * scaleK);
            const headLen = Math.min(len * 0.55, aw * 2.2);
            const headW = aw * 1.3;
            const sx = bx - ux * headLen * 0.7;
            const sy = by - uy * headLen * 0.7;
            const lx = bx - ux * headLen - uy * headW;
            const ly = by - uy * headLen + ux * headW;
            const rx = bx - ux * headLen + uy * headW;
            const ry = by - uy * headLen - ux * headW;

            ctx.save();
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            ctx.strokeStyle = '#0A0C12';
            ctx.lineWidth = aw + 6 * scaleK;
            ctx.beginPath();
            ctx.moveTo(ax, ay);
            ctx.lineTo(sx, sy);
            ctx.stroke();

            ctx.strokeStyle = co.arrow.color || '#FACC15';
            ctx.lineWidth = aw;
            ctx.beginPath();
            ctx.moveTo(ax, ay);
            ctx.lineTo(sx, sy);
            ctx.stroke();

            ctx.beginPath();
            ctx.moveTo(bx, by);
            ctx.lineTo(lx, ly);
            ctx.lineTo(rx, ry);
            ctx.closePath();
            ctx.strokeStyle = '#0A0C12';
            ctx.lineWidth = 5 * scaleK;
            ctx.stroke();
            ctx.fillStyle = co.arrow.color || '#FACC15';
            ctx.fill();
            ctx.restore();
          }

          if (co.card) {
            const cd = co.card;
            const cx0 = mx(cd.x);
            const cy0 = my(cd.y);
            const cw = Math.max(40, cd.w * pw);
            const ch = Math.max(32, cd.h * ph);
            const rad = 14 * scaleK;
            ctx.save();
            ctx.shadowColor = 'rgba(0,0,0,0.65)';
            ctx.shadowBlur = 16 * scaleK;
            ctx.fillStyle = cd.bgColor || '#10141E';
            ctx.beginPath();
            ctx.roundRect(cx0, cy0, cw, ch, rad);
            ctx.fill();
            ctx.shadowBlur = 0;

            ctx.strokeStyle = cd.borderColor || '#FACC15';
            ctx.lineWidth = 4 * scaleK;
            ctx.stroke();

            // Top accent strip
            const barH = 5 * scaleK;
            ctx.fillStyle = cd.accentColor || '#FF5436';
            ctx.beginPath();
            ctx.roundRect(cx0 + 16 * scaleK, cy0 + 10 * scaleK, Math.max(10, cw - 32 * scaleK), barH, barH / 2);
            ctx.fill();

            const fam = cd.fontFamily || 'Arial Black';
            const lines = cd.lines || [];
            if (lines.length > 0) {
              const topY = cy0 + 22 * scaleK;
              const availH = Math.max(20, ch - 30 * scaleK);
              const maxW = Math.max(24, cw - 28 * scaleK);
              const slotH = availH / lines.length;
              ctx.textAlign = 'center';
              ctx.textBaseline = 'middle';
              lines.forEach((ln, idx) => {
                let fs = ln.size && ln.size > 6 ? ln.size * scaleK : (idx === 0 ? 52 : idx === 1 ? 36 : 28) * scaleK;
                ctx.font = `900 ${Math.round(fs)}px "${fam}", Impact, sans-serif`;
                const tw = ctx.measureText(ln.text).width;
                if (tw > maxW) {
                  fs = Math.max(12, fs * (maxW / tw));
                  ctx.font = `900 ${Math.round(fs)}px "${fam}", Impact, sans-serif`;
                }
                const ly = topY + slotH * (idx + 0.5);
                ctx.strokeStyle = '#000000';
                ctx.lineWidth = Math.max(2, fs * 0.14);
                ctx.lineJoin = 'round';
                ctx.strokeText(ln.text, cx0 + cw / 2, ly);
                ctx.fillStyle = ln.color || '#FFFFFF';
                ctx.fillText(ln.text, cx0 + cw / 2, ly);
              });
            }
            ctx.restore();
          }

          ctx.restore();
        } else if (g.template === 'pill-badge' && g.pill) {
          const p = g.pill;
          const fam = p.fontFamily || 'Arial Black';
          const segs = p.segments && p.segments.length > 0 ? p.segments : [{ text: 'VEKTOR PILL', color: '#FFFFFF' }];
          let fs = (p.fontSize && p.fontSize > 8 ? p.fontSize : 54) * scaleK;
          ctx.save();
          ctx.globalAlpha = baseAlpha;
          ctx.font = `900 ${Math.round(fs)}px "${fam}", Impact, sans-serif`;
          const spaceW0 = ctx.measureText(' ').width;
          const measureSegs = () => {
            const ws = segs.map((s) => ctx.measureText(s.text).width);
            let sum = 0;
            segs.forEach((s, i) => {
              sum += ws[i];
              if (i + 1 < segs.length && !/\s$/.test(s.text) && !/^\s/.test(segs[i + 1].text)) {
                sum += ctx.measureText(' ').width;
              }
            });
            return { ws, sum };
          };
          let { ws, sum } = measureSegs();
          const maxTextW = ow * 0.78;
          if (sum > maxTextW && sum > 1) {
            fs = Math.max(18, fs * (maxTextW / sum));
            ctx.font = `900 ${Math.round(fs)}px "${fam}", Impact, sans-serif`;
            ({ ws, sum } = measureSegs());
          }
          const spaceW = spaceW0 > 0 ? ctx.measureText(' ').width : 8;
          const pillW = Math.min(ow * 0.90, sum + 84 * scaleK);
          const pillH = fs * 1.18 + 38 * scaleK;
          const kx = evaluateKeyframedValue(clip, 'x', localTimeSec);
          const ky = evaluateKeyframedValue(clip, 'y', localTimeSec);
          const cx = (p.xPosition ?? 0.5) * ow + kx * (ow * 0.5);
          const cy = (p.yPosition ?? 0.3833) * oh + ky * (oh * 0.5);

          let popScale = evaluateKeyframedValue(clip, 'scale', localTimeSec);
          if (p.popInAnim !== false && !(clip.keyframes.scale && clip.keyframes.scale.length >= 2)) {
            const popDur = Math.max(0.16, Math.min(0.28, clip.durationSec * 0.28));
            if (localTimeSec < popDur) {
              popScale *= 0.72 + 0.28 * easeOutBack(localTimeSec / popDur);
            }
          }

          ctx.translate(cx, cy);
          ctx.scale(popScale, popScale);

          if (p.glowColor) {
            ctx.shadowColor = p.glowColor;
            ctx.shadowBlur = 22 * scaleK;
          } else {
            ctx.shadowColor = 'rgba(0,0,0,0.6)';
            ctx.shadowBlur = 16 * scaleK;
          }
          ctx.fillStyle = p.bgColor || '#131722';
          ctx.beginPath();
          ctx.roundRect(-pillW / 2, -pillH / 2, pillW, pillH, pillH / 2);
          ctx.fill();
          ctx.shadowBlur = 0;

          ctx.strokeStyle = p.borderColor || '#FACC15';
          ctx.lineWidth = Math.max(2, (p.borderWidthPx ?? 5) * scaleK);
          ctx.stroke();

          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          let curX = -sum / 2;
          segs.forEach((s, i) => {
            ctx.strokeStyle = '#000000';
            ctx.lineWidth = Math.max(3, fs * 0.14);
            ctx.lineJoin = 'round';
            ctx.strokeText(s.text, curX, 1);
            ctx.fillStyle = s.color || '#FFFFFF';
            ctx.fillText(s.text, curX, 1);
            curX += ws[i];
            if (i + 1 < segs.length && !/\s$/.test(s.text) && !/^\s/.test(segs[i + 1].text)) {
              curX += spaceW;
            }
          });
          ctx.restore();
        } else if (g.template === 'lower-third-pill' && g.lowerThird) {
          const lt = g.lowerThird;
          const scaleH = oh / 1080;
          const fam = lt.fontFamily || 'Segoe UI';
          const title = (lt.title || '').trim();
          const subtitle = (lt.subtitle || '').trim();
          const hasSub = subtitle.length > 0;
          let titleFs = (lt.titleSize && lt.titleSize > 8 ? lt.titleSize : 34) * scaleH;
          let subFs = (lt.subtitleSize && lt.subtitleSize > 8 ? lt.subtitleSize : 21) * scaleH;

          const accentW = 6 * scaleH;
          const accentGap = 14 * scaleH;
          const padLeft = 17 * scaleH;
          const padRight = 23 * scaleH;
          const padY = 14 * scaleH;
          const maxPillW = ow * 0.86;
          const maxTextW = Math.max(80, maxPillW - padLeft - accentW - accentGap - padRight);

          ctx.save();
          ctx.globalAlpha = baseAlpha;
          ctx.font = `700 ${Math.round(titleFs)}px "${fam}", "Segoe UI", sans-serif`;
          let titleW = ctx.measureText(title).width;
          if (titleW > maxTextW && titleW > 1) {
            titleFs = Math.max(14 * scaleH, titleFs * (maxTextW / titleW));
            ctx.font = `700 ${Math.round(titleFs)}px "${fam}", "Segoe UI", sans-serif`;
            titleW = ctx.measureText(title).width;
          }

          let subW = 0;
          if (hasSub) {
            ctx.font = `500 ${Math.round(subFs)}px "${fam}", "Segoe UI", sans-serif`;
            subW = ctx.measureText(subtitle).width;
            if (subW > maxTextW && subW > 1) {
              subFs = Math.max(11 * scaleH, subFs * (maxTextW / subW));
              ctx.font = `500 ${Math.round(subFs)}px "${fam}", "Segoe UI", sans-serif`;
              subW = ctx.measureText(subtitle).width;
            }
          }

          const contentW = Math.max(60 * scaleH, titleW, subW);
          const pillW = Math.min(maxPillW, padLeft + accentW + accentGap + contentW + padRight);
          const pillH = hasSub
            ? titleFs * 1.22 + subFs * 1.2 + padY * 2
            : titleFs * 1.24 + padY * 2;
          const isCenter = lt.anchor === 'bottom-center';
          const marginX = Math.max(0.02, Math.min(0.35, lt.marginX ?? 0.05));
          const bottomMargin = Math.max(0, Math.min(480, lt.bottomMarginPx ?? 112)) * scaleH;

          const kx = evaluateKeyframedValue(clip, 'x', localTimeSec);
          const ky = evaluateKeyframedValue(clip, 'y', localTimeSec);
          const x0 = (isCenter ? (ow - pillW) * 0.5 : marginX * ow) + kx * (ow * 0.5);
          const y0 = oh - bottomMargin - pillH + ky * (oh * 0.5);
          const rad = Math.max(12 * scaleH, Math.min(pillH * 0.5, pillH * 0.21));

          ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
          ctx.shadowBlur = 14 * scaleH;
          ctx.shadowOffsetY = 4 * scaleH;
          ctx.globalAlpha = baseAlpha * Math.max(0.2, Math.min(1, lt.bgAlpha ?? 0.92));
          ctx.fillStyle = lt.bgColor || '#0F1420';
          ctx.beginPath();
          ctx.roundRect(x0, y0, pillW, pillH, rad);
          ctx.fill();
          ctx.shadowBlur = 0;
          ctx.shadowOffsetY = 0;

          ctx.globalAlpha = baseAlpha * (lt.borderColor ? 0.85 : 0.18);
          ctx.strokeStyle = lt.borderColor || '#FFFFFF';
          ctx.lineWidth = Math.max(1, 1.5 * scaleH);
          ctx.stroke();

          // Left accent bar
          ctx.globalAlpha = baseAlpha;
          const barY = y0 + padY * 0.65;
          const barH = Math.max(16 * scaleH, pillH - padY * 1.3);
          ctx.fillStyle = lt.accentColor || '#FACC15';
          ctx.beginPath();
          ctx.roundRect(x0 + padLeft, barY, accentW, barH, accentW * 0.5);
          ctx.fill();

          const textX = x0 + padLeft + accentW + accentGap;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          if (hasSub) {
            const gapY = 3 * scaleH;
            const totalTextH = titleFs * 1.1 + gapY + subFs * 1.05;
            const topY = y0 + (pillH - totalTextH) * 0.5;
            ctx.font = `700 ${Math.round(titleFs)}px "${fam}", "Segoe UI", sans-serif`;
            ctx.fillStyle = lt.titleColor || '#FFFFFF';
            ctx.fillText(title, textX, topY + titleFs * 0.52);

            ctx.font = `500 ${Math.round(subFs)}px "${fam}", "Segoe UI", sans-serif`;
            ctx.fillStyle = lt.subtitleColor || '#CBD5E1';
            ctx.fillText(subtitle, textX, topY + titleFs * 1.1 + gapY + subFs * 0.5);
          } else {
            ctx.font = `700 ${Math.round(titleFs)}px "${fam}", "Segoe UI", sans-serif`;
            ctx.fillStyle = lt.titleColor || '#FFFFFF';
            ctx.fillText(title, textX, y0 + pillH * 0.5);
          }
          ctx.restore();
        }
      }

      for (const { clip, localTimeSec } of activeTextClips) {
        const st = clip.text;
        if (!st || !st.content.trim()) continue;
        const m = computeTextMotion(clip, localTimeSec);
        if (m.alpha <= 0.005) continue;

        let displayContent = st.content;
        if (m.revealRatio < 0.999) {
          const chars = Array.from(st.content);
          const count = Math.max(1, Math.ceil(chars.length * m.revealRatio));
          displayContent = chars.slice(0, count).join('');
        }

        ctx.save();
        ctx.globalAlpha = Math.max(0, Math.min(1, m.alpha));
        const fontWeight = st.bold ? '700' : '400';
        const fontStyle = st.italic ? 'italic' : 'normal';
        const family = st.fontFamily.includes(',')
          ? st.fontFamily
          : `"${st.fontFamily}", "Segoe UI", sans-serif`;
        ctx.font = `${fontStyle} ${fontWeight} ${st.fontSize}px ${family}`;
        ctx.textAlign = st.align;
        ctx.textBaseline = 'middle';

        // Support letter spacing on Chromium/WebView2 Canvas2D
        const totalTracking = (st.letterSpacing ?? 0) + m.extraTracking;
        if ('letterSpacing' in ctx) {
          (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = `${totalTracking.toFixed(1)}px`;
        }

        const lines = displayContent.split('\n');
        const lineH = st.fontSize * 1.24;
        const kx = evaluateKeyframedValue(clip, 'x', localTimeSec);
        const ky = evaluateKeyframedValue(clip, 'y', localTimeSec);
        const kScale = evaluateKeyframedValue(clip, 'scale', localTimeSec);
        const px = st.x * ow + kx * (ow * 0.5) + m.dx;
        const py = st.y * oh + ky * (oh * 0.5) + m.dy;

        ctx.translate(px, py);
        const totalScale = m.scale * kScale;
        if (Math.abs(totalScale - 1) > 0.002) {
          ctx.scale(totalScale, totalScale);
        }

        if (st.bgOpacity > 0.02) {
          const maxW = Math.max(...lines.map((l) => ctx.measureText(l).width));
          const padX = 22;
          const padY = 12;
          const boxW = maxW + padX * 2;
          const boxH = lines.length * lineH + padY * 2;
          let bx = -boxW / 2;
          if (st.align === 'left') bx = -padX;
          else if (st.align === 'right') bx = -maxW - padX;
          const by = -boxH / 2;

          ctx.save();
          ctx.globalAlpha = Math.max(0, Math.min(1, m.alpha * st.bgOpacity));
          ctx.fillStyle = st.bgColor;
          ctx.beginPath();
          ctx.roundRect(bx, by, boxW, boxH, 8);
          ctx.fill();
          ctx.restore();
        }

        const startY = -((lines.length - 1) * lineH) / 2;
        if ((st.strokeWidth ?? 0) > 0.2) {
          ctx.strokeStyle = st.strokeColor ?? '#000000';
          ctx.lineWidth = (st.strokeWidth ?? 0) * 2;
          ctx.lineJoin = 'round';
          lines.forEach((line, idx) => {
            ctx.strokeText(line, 0, startY + idx * lineH);
          });
        }

        ctx.fillStyle = st.color;
        ctx.shadowColor = 'rgba(0,0,0,0.72)';
        ctx.shadowBlur = 8;
        ctx.shadowOffsetY = 2;
        lines.forEach((line, idx) => {
          ctx.fillText(line, 0, startY + idx * lineH);
        });
        ctx.restore();
      }

      // Render Viral Word-by-Word Animated Captions (matching Rust libass presets!)
      if (activeCaptions.length > 0) {
        const cue = activeCaptions[activeCaptions.length - 1];
        const preset = captionStyle.preset || 'clean-auto';
        const isPortrait = oh > ow;
        const uppercase = captionStyle.uppercase || preset === 'hormozi-pop' || preset === 'hyper-meme';
        const rawWords =
          cue.words && cue.words.length > 0
            ? cue.words
            : cue.text
                .split(/\s+/)
                .filter(Boolean)
                .map((word, idx, arr) => {
                  const span = Math.max(0.1, cue.endSec - cue.startSec) / Math.max(1, arr.length);
                  return {
                    word,
                    startSec: cue.startSec + idx * span,
                    endSec: cue.startSec + (idx + 1) * span,
                    emphasis: word.endsWith('!') || word.endsWith('?'),
                  };
                });

        const activeWordIdx = rawWords.findIndex((w, i) => {
          const nextEnd = i + 1 < rawWords.length ? Math.max(w.endSec, rawWords[i + 1].startSec) : cue.endSec;
          return currentTimeSec >= w.startSec && currentTimeSec <= nextEnd;
        });

        const fontFamily =
          captionStyle.fontFamily ||
          (preset === 'hormozi-pop' || preset === 'hyper-meme' ? 'Impact' : 'Segoe UI');
        const fs =
          captionStyle.fontSize > 10
            ? captionStyle.fontSize * (isPortrait ? 0.68 : 0.72)
            : preset === 'hyper-meme'
              ? isPortrait ? 58 : 48
              : preset === 'hormozi-pop'
                ? isPortrait ? 52 : 44
                : isPortrait ? 34 : 30;

        const cy = oh * Math.max(0.12, Math.min(0.94, captionStyle.yPosition || 0.78));
        ctx.save();
        ctx.font = `800 ${Math.round(fs)}px "${fontFamily}", "Segoe UI", sans-serif`;
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'left';

        const displayWords = rawWords.map((w) => (uppercase ? w.word.toUpperCase() : w.word));
        const spaceW = ctx.measureText(' ').width;
        const wordWidths = displayWords.map((w) => ctx.measureText(w).width);
        const totalW = wordWidths.reduce((a, b) => a + b, 0) + Math.max(0, displayWords.length - 1) * spaceW;

        ctx.translate(ow / 2, cy);
        if (preset === 'hyper-meme' && activeWordIdx >= 0) {
          const tiltRad = (((activeWordIdx % 2 === 0 ? -2.8 : 2.8) * Math.PI) / 180);
          ctx.rotate(tiltRad);
        }

        if (preset === 'clean-auto') {
          const boxW = Math.min(ow * 0.88, totalW + 34);
          const boxH = fs * 1.48;
          ctx.fillStyle = 'rgba(10, 12, 16, 0.78)';
          ctx.beginPath();
          ctx.roundRect(-boxW / 2, -boxH / 2, boxW, boxH, 10);
          ctx.fill();
        }

        const memeColors = [captionStyle.highlightColor || '#FACC15', '#FF5436', '#4ADE80', '#22D3EE'];
        let cursorX = -totalW / 2;
        const scaleFit = totalW > ow * 0.84 ? (ow * 0.84) / totalW : 1;
        if (scaleFit < 1) ctx.scale(scaleFit, scaleFit);

        for (let i = 0; i < displayWords.length; i++) {
          const wordTxt = displayWords[i];
          const wWidth = wordWidths[i];
          const isActive = i === activeWordIdx && preset !== 'clean-auto';
          const isEmph = Boolean(rawWords[i].emphasis) && preset === 'hyper-meme';

          ctx.save();
          ctx.translate(cursorX + wWidth / 2, 0);
          if (isActive) {
            const popScale = isEmph ? 1.2 : preset === 'hyper-meme' ? 1.12 : 1.08;
            ctx.scale(popScale, popScale);
          }
          ctx.textAlign = 'center';

          if (preset !== 'clean-auto') {
            ctx.strokeStyle = captionStyle.outlineColor || '#000000';
            ctx.lineWidth = preset === 'podcast-minimal' ? 4 : 9;
            ctx.lineJoin = 'round';
            ctx.strokeText(wordTxt, 0, 0);
          }

          ctx.shadowColor = 'rgba(0,0,0,0.82)';
          ctx.shadowBlur = preset === 'clean-auto' ? 0 : 8;
          ctx.shadowOffsetY = preset === 'clean-auto' ? 0 : 3;
          ctx.fillStyle = isActive
            ? preset === 'hyper-meme'
              ? memeColors[i % memeColors.length]
              : captionStyle.highlightColor || '#FACC15'
            : captionStyle.primaryColor || '#FFFFFF';
          ctx.fillText(wordTxt, 0, 0);
          ctx.restore();

          cursorX += wWidth + spaceW;
        }
        ctx.restore();
      }

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.overlayTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.overlayCanvas);
    } else {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.overlayTex);
    }

    this.applyBlendMode(gl, 'normal');
    gl.disable(gl.CULL_FACE);
    gl.uniformMatrix4fv(this.uniforms.u_mvp, false, buildIdentityMvp());
    gl.uniform2f(this.uniforms.u_blurVel, 0, 0);
    gl.uniform1i(this.uniforms.u_hasMatte, 0);
    gl.uniform4f(this.uniforms.u_crop, 0, 0, 0, 0);
    gl.uniform1f(this.uniforms.u_opacity, 1);
    this.bindColorUniforms(gl, {
      exposure: 0,
      contrast: 0,
      saturation: 0,
      vibrance: 0,
      temperature: 0,
      tint: 0,
      highlights: 0,
      shadows: 0,
      vignette: 0,
      lift: [0, 0, 0],
      gamma: [0, 0, 0],
      gain: [0, 0, 0],
      lutId: 'none',
    });
    this.bindChromaAndMaskUniforms(gl, undefined, undefined, currentTimeSec);
    gl.uniform1i(this.uniforms.u_transType, 0);
    gl.uniform1f(this.uniforms.u_transProg, 1);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /**
   * Captures the currently composited WebGL2 canvas as a PNG or WebP Blob for graded still/thumbnail export.
   */
  async captureStillDataUrl(mime: 'image/png' | 'image/webp' = 'image/png', quality = 0.96): Promise<string | null> {
    if (this.canvas.width === 0 || this.canvas.height === 0) return null;
    try {
      return this.canvas.toDataURL(mime, quality);
    } catch {
      return null;
    }
  }

  dispose() {
    const gl = this.gl;
    if (!gl) return;
    for (const t of this.layerTextures) gl.deleteTexture(t);
    if (this.overlayTex) gl.deleteTexture(this.overlayTex);
    if (this.lut3dTex) gl.deleteTexture(this.lut3dTex);
    if (this.maskTex) gl.deleteTexture(this.maskTex);
    if (this.matteTex) gl.deleteTexture(this.matteTex);
    if (this.program) gl.deleteProgram(this.program);
    if (this.vao) gl.deleteVertexArray(this.vao);
  }
}
