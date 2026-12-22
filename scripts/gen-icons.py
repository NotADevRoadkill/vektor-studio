import math
import os
import struct
import zlib

OUT_DIR = os.path.join(os.path.dirname(__file__), "..", "src-tauri", "icons")
os.makedirs(OUT_DIR, exist_ok=True)


def render_rgba(size: int) -> bytes:
    """Render Vektor geometric 'V' mark on rounded obsidian tile with vermilion/amber slash."""
    buf = bytearray(size * size * 4)
    cx = (size - 1) / 2.0
    cy = (size - 1) / 2.0
    r_corner = size * 0.22
    half = size * 0.46

    for y in range(size):
        for x in range(size):
            dx = abs(x - cx) - (half - r_corner)
            dy = abs(y - cy) - (half - r_corner)
            dist = math.hypot(max(dx, 0.0), max(dy, 0.0)) - r_corner
            alpha = max(0.0, min(1.0, 0.5 - dist))

            # Obsidian gradient background
            t = y / max(1, size - 1)
            bg_r = 16 + int(10 * (1 - t))
            bg_g = 19 + int(12 * (1 - t))
            bg_b = 27 + int(16 * (1 - t))

            # Subtle border highlight
            if -1.5 < dist < 0.0:
                bg_r = min(255, bg_r + 28)
                bg_g = min(255, bg_g + 32)
                bg_b = min(255, bg_b + 42)

            # Geometric V mark (normalized [-1, 1])
            nx = (x - cx) / (size * 0.34)
            ny = (y - cy) / (size * 0.34)

            # Left stroke: x from -0.78 to 0.0 as y goes -0.68 to 0.72
            r, g, b = bg_r, bg_g, bg_b
            in_y = -0.68 <= ny <= 0.72
            if in_y:
                u = (ny + 0.68) / 1.40
                left_x = -0.78 + 0.78 * u
                right_x = 0.78 - 0.78 * u
                stroke_w = 0.21
                if abs(nx - left_x) < stroke_w:
                    # Crisp platinum white left blade
                    r, g, b = 242, 245, 250
                if abs(nx - right_x) < stroke_w:
                    # Signature vermilion-amber right blade
                    r = int(255)
                    g = int(84 + 70 * (1 - u))
                    b = int(54 - 20 * (1 - u))

            idx = (y * size + x) * 4
            buf[idx] = r
            buf[idx + 1] = g
            buf[idx + 2] = b
            buf[idx + 3] = int(alpha * 255)
    return bytes(buf)


def encode_png(size: int, rgba: bytes) -> bytes:
    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    raw = bytearray()
    stride = size * 4
    for y in range(size):
        raw.append(0)
        raw.extend(rgba[y * stride : (y + 1) * stride])

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(bytes(raw), 9))
        + chunk(b"IEND", b"")
    )


def write_ico(path: str, sizes: list[int]) -> None:
    pngs = [(s, encode_png(s, render_rgba(s))) for s in sizes]
    header = struct.pack("<HHH", 0, 1, len(pngs))
    offset = 6 + 16 * len(pngs)
    entries = bytearray()
    payload = bytearray()
    for s, data in pngs:
        dim = 0 if s >= 256 else s
        entries.extend(struct.pack("<BBBBHHII", dim, dim, 0, 0, 1, 32, len(data), offset))
        offset += len(data)
        payload.extend(data)
    with open(path, "wb") as f:
        f.write(header + entries + payload)


for fname, sz in [
    ("32x32.png", 32),
    ("128x128.png", 128),
    ("128x128@2x.png", 256),
    ("icon.png", 256),
]:
    with open(os.path.join(OUT_DIR, fname), "wb") as f:
        f.write(encode_png(sz, render_rgba(sz)))

write_ico(os.path.join(OUT_DIR, "icon.ico"), [16, 32, 48, 256])
print("Generated Vektor studio icons in", OUT_DIR)
