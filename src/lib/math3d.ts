import type { TimelineClip } from '../types/project';

export interface Layer25DParams {
  tx: number; // normalized -1..1
  ty: number; // normalized -1..1 (positive = down in Vektor UI coordinates)
  tz: number; // depth offset (-2..2, 0 = screen plane)
  scale: number; // 1.0 = fit
  rotXDeg: number; // pitch around X axis
  rotYDeg: number; // yaw around Y axis
  rotZDeg: number; // roll around Z axis (matches 2D rotation)
  fovDeg: number; // vertical FOV in degrees (20..90, default 45)
  canvasAspect: number; // width / height
  mediaAspect: number; // mediaW / mediaH
}

export const DEFAULT_FOV_DEG = 45;
export const CAMERA_NEAR = 0.05;
export const CAMERA_FAR = 100.0;

/**
 * Column-major 4x4 matrix multiplication: out = a * b
 */
export function mat4Multiply(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4 + 0];
    const b1 = b[col * 4 + 1];
    const b2 = b[col * 4 + 2];
    const b3 = b[col * 4 + 3];
    out[col * 4 + 0] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out;
}

/**
 * Right-handed OpenGL/WebGL NDC (-1..1 Z) perspective projection matrix.
 * Matches `glam::Mat4::perspective_rh_gl` (and adapted to 0..1 Z in wgpu via depth remap).
 */
export function buildPerspectiveMatrix(
  fovDeg: number,
  aspect: number,
  near = CAMERA_NEAR,
  far = CAMERA_FAR
): Float32Array {
  const clampedFov = Math.max(15, Math.min(120, fovDeg || DEFAULT_FOV_DEG));
  const f = 1.0 / Math.tan(((clampedFov * Math.PI) / 180) * 0.5);
  const nf = 1.0 / (near - far);
  const safeAspect = Math.max(0.05, aspect || 16 / 9);

  const m = new Float32Array(16);
  m[0] = f / safeAspect;
  m[5] = f;
  m[10] = (far + near) * nf;
  m[11] = -1.0;
  m[14] = 2.0 * far * near * nf;
  return m;
}

/**
 * Builds the exact MVP matrix for a 2.5D video/image quad with local vertices in [-1, 1] x [-1, 1].
 *
 * Parity guarantee:
 * When tz = 0, rotXDeg = 0, rotYDeg = 0, camera distance = 1 / tan(fov/2),
 * projected NDC (x/w, y/w) matches Vektor's original 2D vertex shader identically!
 *
 * World space conventions:
 * - Screen plane sits at z = 0, spanning [-canvasAspect, +canvasAspect] in X and [-1, +1] in Y.
 * - Camera sits at (0, 0, camDist) looking toward -Z (right-handed Y-up).
 * - Rotation order: YXZ (rotY yaw -> rotX pitch -> rotZ roll).
 */
export function build25DLayerMvp(p: Layer25DParams): Float32Array {
  const canvasAspect = Math.max(0.05, p.canvasAspect || 16 / 9);
  const mediaAspect = Math.max(0.05, p.mediaAspect || canvasAspect);
  const fovDeg = Math.max(15, Math.min(120, p.fovDeg || DEFAULT_FOV_DEG));
  const camDist = 1.0 / Math.tan(((fovDeg * Math.PI) / 180) * 0.5);

  // Fit quad inside [-canvasAspect..canvasAspect] x [-1..1] world units
  let fitX = 1.0;
  let fitY = 1.0;
  if (mediaAspect > canvasAspect) {
    fitY = canvasAspect / mediaAspect;
  } else {
    fitX = mediaAspect / canvasAspect;
  }
  const sx = fitX * canvasAspect * p.scale;
  const sy = fitY * p.scale;

  // Euler angles in radians (YXZ order: R = Ry * Rx * Rz)
  const rx = (p.rotXDeg * Math.PI) / 180;
  const ry = (p.rotYDeg * Math.PI) / 180;
  const rz = (p.rotZDeg * Math.PI) / 180;

  const cx = Math.cos(rx);
  const sxr = Math.sin(rx);
  const cy = Math.cos(ry);
  const syr = Math.sin(ry);
  const cz = Math.cos(rz);
  const szr = Math.sin(rz);

  // R = Ry * Rx * Rz
  const r00 = cy * cz + syr * sxr * szr;
  const r01 = -cy * szr + syr * sxr * cz;
  const r02 = syr * cx;

  const r10 = cx * szr;
  const r11 = cx * cz;
  const r12 = -sxr;

  const r20 = -syr * cz + cy * sxr * szr;
  const r21 = syr * szr + cy * sxr * cz;
  const r22 = cy * cx;

  // World translation: tx in NDC maps to tx * canvasAspect in world X; ty flips sign (+down -> -Y)
  // Scale tz by camDist * 0.5 so tz = +1 moves halfway closer to camera and tz = -1 moves behind plane
  const wx = p.tx * canvasAspect;
  const wy = -p.ty;
  const wz = p.tz * camDist * 0.5;

  // Model-View matrix (camera at (0, 0, camDist) -> subtract camDist from Z)
  const mv = new Float32Array(16);
  mv[0] = r00 * sx;
  mv[1] = r10 * sx;
  mv[2] = r20 * sx;
  mv[3] = 0;

  mv[4] = r01 * sy;
  mv[5] = r11 * sy;
  mv[6] = r21 * sy;
  mv[7] = 0;

  mv[8] = r02;
  mv[9] = r12;
  mv[10] = r22;
  mv[11] = 0;

  mv[12] = wx;
  mv[13] = wy;
  mv[14] = wz - camDist;
  mv[15] = 1;

  const proj = buildPerspectiveMatrix(fovDeg, canvasAspect, CAMERA_NEAR, CAMERA_FAR);
  return mat4Multiply(proj, mv);
}

/**
 * Identity MVP for full-frame 2D overlay quads (no perspective distortion).
 */
export function buildIdentityMvp(): Float32Array {
  const m = new Float32Array(16);
  m[0] = 1;
  m[5] = 1;
  m[10] = 1;
  m[15] = 1;
  return m;
}

/**
 * Projects a 3D point (x, y, z, 1) through a column-major 4x4 MVP matrix into NDC (x, y, z).
 */
export function projectPoint(mvp: Float32Array, x: number, y: number, z = 0): [number, number, number] {
  const ox = mvp[0] * x + mvp[4] * y + mvp[8] * z + mvp[12];
  const oy = mvp[1] * x + mvp[5] * y + mvp[9] * z + mvp[13];
  const oz = mvp[2] * x + mvp[6] * y + mvp[10] * z + mvp[14];
  const ow = mvp[3] * x + mvp[7] * y + mvp[11] * z + mvp[15];
  const invW = Math.abs(ow) > 1e-6 ? 1.0 / ow : 1.0;
  return [ox * invW, oy * invW, oz * invW];
}

export function hasActive3DTransform(clip: TimelineClip): boolean {
  const t = clip.transform;
  if (
    Math.abs(t.z ?? 0) > 1e-4 ||
    Math.abs(t.rotX ?? 0) > 1e-4 ||
    Math.abs(t.rotY ?? 0) > 1e-4 ||
    Math.abs(t.motionBlur ?? 0) > 1e-4
  ) {
    return true;
  }
  const hasAnim = (kfs?: { value: number }[]) =>
    Boolean(kfs && kfs.some((k) => Math.abs(k.value) > 1e-4));
  return (
    hasAnim(clip.keyframes?.z) ||
    hasAnim(clip.keyframes?.rotX) ||
    hasAnim(clip.keyframes?.rotY)
  );
}
