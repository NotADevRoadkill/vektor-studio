import { describe, expect, it } from 'vitest';
import { build25DLayerMvp, projectPoint } from './math3d';

describe('math3d 2.5D projection parity', () => {
  it('matches original 2D vertex shader exactly when z=0, rotX=0, rotY=0', () => {
    const canvasAspect = 16 / 9;
    const mediaAspect = 4 / 3;
    const tx = 0.25;
    const ty = -0.15;
    const scale = 0.85;
    const rotDeg = 32;
    const rotRad = (rotDeg * Math.PI) / 180;

    const mvp = build25DLayerMvp({
      tx,
      ty,
      tz: 0,
      scale,
      rotXDeg: 0,
      rotYDeg: 0,
      rotZDeg: rotDeg,
      fovDeg: 45,
      canvasAspect,
      mediaAspect,
    });

    const corners: [number, number][] = [
      [-1, -1],
      [1, -1],
      [-1, 1],
      [1, 1],
    ];

    // Original 2D vertex shader reference
    const fitX = mediaAspect > canvasAspect ? 1.0 : mediaAspect / canvasAspect;
    const fitY = mediaAspect > canvasAspect ? canvasAspect / mediaAspect : 1.0;

    for (const [ax, ay] of corners) {
      let px = ax * fitX * scale * canvasAspect;
      let py = ay * fitY * scale;
      const c = Math.cos(rotRad);
      const s = Math.sin(rotRad);
      const rx = px * c - py * s;
      const ry = px * s + py * c;
      const refX = rx / canvasAspect + tx;
      const refY = ry - ty;

      const [ndcX, ndcY] = projectPoint(mvp, ax, ay, 0);
      expect(ndcX).toBeCloseTo(refX, 5);
      expect(ndcY).toBeCloseTo(refY, 5);
    }
  });

  it('applies perspective foreshortening under rotY yaw and Z depth', () => {
    const mvpYaw = build25DLayerMvp({
      tx: 0,
      ty: 0,
      tz: 0,
      scale: 1,
      rotXDeg: 0,
      rotYDeg: 45,
      rotZDeg: 0,
      fovDeg: 45,
      canvasAspect: 16 / 9,
      mediaAspect: 16 / 9,
    });

    const leftTop = projectPoint(mvpYaw, -1, 1, 0);
    const rightTop = projectPoint(mvpYaw, 1, 1, 0);
    // Rotating +45 deg around Y moves right edge (-Z, farther) and left edge (+Z, closer),
    // so left edge appears taller in Y than right edge!
    expect(leftTop[1]).toBeGreaterThan(rightTop[1]);

    // Pushing plane away (tz = -1) shrinks projected corners
    const mvpFar = build25DLayerMvp({
      tx: 0,
      ty: 0,
      tz: -1,
      scale: 1,
      rotXDeg: 0,
      rotYDeg: 0,
      rotZDeg: 0,
      fovDeg: 45,
      canvasAspect: 16 / 9,
      mediaAspect: 16 / 9,
    });
    const farCorner = projectPoint(mvpFar, 1, 1, 0);
    expect(farCorner[0]).toBeCloseTo(2 / 3, 4);
    expect(farCorner[1]).toBeCloseTo(2 / 3, 4);
  });
});
