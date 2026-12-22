import { describe, expect, it } from 'vitest';
import { getCachedCubeLut, parseCubeLutText, setCachedCubeLut } from './cubeLut';

describe('cubeLut 3D .cube parser', () => {
  it('parses a valid 2x2x2 .cube 3D LUT into RGBA8 Uint8Array and caches it', () => {
    const sampleCube = `
# Vektor test LUT
TITLE "Cinematic Warm"
LUT_3D_SIZE 2
DOMAIN_MIN 0.0 0.0 0.0
DOMAIN_MAX 1.0 1.0 1.0
0.0 0.0 0.0
1.0 0.0 0.0
0.0 1.0 0.0
1.0 1.0 0.0
0.0 0.0 1.0
1.0 0.0 1.0
0.0 1.0 1.0
1.0 1.0 1.0
`;
    const parsed = parseCubeLutText(sampleCube);
    expect(parsed).not.toBeNull();
    expect(parsed!.size).toBe(2);
    expect(parsed!.title).toBe('Cinematic Warm');
    expect(parsed!.data.length).toBe(2 * 2 * 2 * 4);
    // First entry black (0,0,0,255), last entry white (255,255,255,255)
    expect(Array.from(parsed!.data.slice(0, 4))).toEqual([0, 0, 0, 255]);
    expect(Array.from(parsed!.data.slice(28, 32))).toEqual([255, 255, 255, 255]);

    setCachedCubeLut('C:/luts/warm.cube', parsed!);
    expect(getCachedCubeLut('C:/luts/warm.cube')?.title).toBe('Cinematic Warm');
  });

  it('rejects invalid or truncated .cube files', () => {
    expect(parseCubeLutText('LUT_3D_SIZE 1\n0 0 0')).toBeNull();
    expect(parseCubeLutText('LUT_3D_SIZE 2\n0 0 0\n1 1 1')).toBeNull();
  });
});
