"""Regenerate the calendar/check mark SVG, PNG and Windows ICO using Pillow."""
import io
from pathlib import Path
import struct
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
SIZE = 1024
SCALE = SIZE / 256

SVG = '''<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">
  <defs><linearGradient id="teal" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#368f8f"/><stop offset="1" stop-color="#206363"/></linearGradient></defs>
  <rect x="8" y="8" width="240" height="240" rx="56" fill="url(#teal)"/>
  <rect x="58" y="68" width="140" height="140" rx="22" fill="#f5fbfb"/>
  <path d="M90 52V82M166 52V82" fill="none" stroke="#f5fbfb" stroke-width="14" stroke-linecap="round"/>
  <path d="M58 106H198" fill="none" stroke="#2a7b7b" stroke-width="8"/>
  <path d="M90 151L115 175L167 128" fill="none" stroke="#1f6161" stroke-width="18" stroke-linecap="round" stroke-linejoin="round"/>
</svg>
'''

image = Image.new('RGBA', (SIZE, SIZE))
gradient = Image.new('RGBA', (SIZE, SIZE))
draw = ImageDraw.Draw(gradient)
for y in range(SIZE):
    t = max(0, min(1, (y / SCALE - 8) / 240))
    color = tuple(round(a + (b - a) * t) for a, b in zip((54, 143, 143), (32, 99, 99)))
    draw.line((0, y, SIZE, y), fill=(*color, 255))
mask = Image.new('L', (SIZE, SIZE))
ImageDraw.Draw(mask).rounded_rectangle(tuple(v * SCALE for v in (8, 8, 248, 248)), radius=56 * SCALE, fill=255)
image.paste(gradient, (0, 0), mask)
draw = ImageDraw.Draw(image)
draw.rounded_rectangle(tuple(v * SCALE for v in (58, 68, 198, 208)), radius=22 * SCALE, fill='#f5fbfb')


def stroke(points, color, width):
    scaled = [(x * SCALE, y * SCALE) for x, y in points]
    draw.line(scaled, fill=color, width=round(width * SCALE), joint='curve')
    radius = width * SCALE / 2
    for x, y in scaled:
        draw.ellipse((x - radius, y - radius, x + radius, y + radius), fill=color)


stroke([(90, 52), (90, 82)], '#f5fbfb', 14)
stroke([(166, 52), (166, 82)], '#f5fbfb', 14)
draw.line(tuple(v * SCALE for v in (58, 106, 198, 106)), fill='#2a7b7b', width=round(8 * SCALE))
stroke([(90, 151), (115, 175), (167, 128)], '#1f6161', 18)
def encode_bmp_frame(frame):
    """Encode a 32-bit RGBA image as a Windows ICO DIB with a valid 1-bpp AND mask."""
    rgba = frame.convert('RGBA')
    width, height = rgba.size
    pixels = rgba.tobytes()
    xor_rows = bytearray()
    mask_stride = ((width + 31) // 32) * 4
    and_mask = bytearray(mask_stride * height)
    for dst_y, src_y in enumerate(range(height - 1, -1, -1)):
        row_start = src_y * width * 4
        mask_row = dst_y * mask_stride
        for x in range(width):
            idx = row_start + x * 4
            r, g, b, a = pixels[idx], pixels[idx + 1], pixels[idx + 2], pixels[idx + 3]
            xor_rows.extend((b, g, r, a))
            if a == 0:
                and_mask[mask_row + (x >> 3)] |= 0x80 >> (x & 7)
    header = struct.pack(
        '<IiiHHIIiiII',
        40,
        width,
        height * 2,
        1,
        32,
        0,
        len(xor_rows) + len(and_mask),
        0,
        0,
        0,
        0,
    )
    return header + bytes(xor_rows) + bytes(and_mask)


def encode_png_frame(frame):
    buffer = io.BytesIO()
    frame.convert('RGBA').save(buffer, format='PNG')
    return buffer.getvalue()


def save_ico(source_image, destination, sizes):
    """Write a spec-compliant multi-resolution Windows ICO file."""
    entries = []
    payloads = []
    for size in sizes:
        frame = source_image.resize((size, size), Image.Resampling.LANCZOS)
        payload = encode_png_frame(frame) if size >= 256 else encode_bmp_frame(frame)
        dim = size if size < 256 else 0
        entries.append((dim, dim, 0, 0, 1, 32, len(payload)))
        payloads.append(payload)
    out = bytearray(struct.pack('<HHH', 0, 1, len(entries)))
    offset = 6 + 16 * len(entries)
    for entry in entries:
        out.extend(struct.pack('<BBBBHHII', *entry, offset))
        offset += entry[6]
    for payload in payloads:
        out.extend(payload)
    destination.write_bytes(bytes(out))


icon = image.resize((256, 256), Image.Resampling.LANCZOS)
(ROOT / 'app/icon.svg').write_text(SVG, encoding='utf-8')
icon.save(ROOT / 'app/icon.png')
# Standard Windows ICO: 32bpp DIB + 1bpp AND mask for <=128px, PNG for 256px.
save_ico(image, ROOT / 'app/icon.ico', (16, 20, 24, 32, 40, 48, 64, 128, 256))
# Keep the taskbar's Shell resource separate from legacy EXE/icon.ico cache entries.
(ROOT / 'app/taskbar.ico').write_bytes((ROOT / 'app/icon.ico').read_bytes())
print('Generated misty-teal icon.svg, icon.png, icon.ico and taskbar.ico (16–256 px).')
