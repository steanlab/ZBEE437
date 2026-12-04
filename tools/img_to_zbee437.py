#!/usr/bin/env python3
"""Generates a 4-color BWRY test card or converts any PNG/JPG to ZBee437 custom_image JSON."""
import argparse, base64, json
from pathlib import Path
from PIL import Image, ImageDraw

PALETTE = (
    (0, 0, 0),       # 0: Black
    (255, 255, 255), # 1: White
    (255, 220, 0),   # 2: Yellow
    (210, 0, 0),     # 3: Red
)

def make_test_card():
    im = Image.new("RGB", (480, 176), (255, 255, 255))
    d = ImageDraw.Draw(im)
    # 4 цветные вертикальные полосы: Black, White, Yellow, Red
    for i, col in enumerate(PALETTE):
        d.rectangle([i * 120, 16, (i + 1) * 120 - 1, 159], fill=col)
    # Контрастная рамка по периметру (проверка обрезки краёв)
    d.rectangle([0, 0, 479, 175], outline=(0, 0, 0), width=4)
    # Угловой маркер в верхнем левом углу (красный квадрат) и нижнем правом (жёлтый)
    d.rectangle([6, 6, 30, 30], fill=(210, 0, 0))
    d.rectangle([449, 145, 473, 169], fill=(255, 220, 0))
    return im

def quantize_bwry(im, w, h):
    im = im.convert("RGB").resize((w, h), Image.Resampling.LANCZOS)
    pal_img = Image.new("P", (1, 1))
    flat = [c for rgb in PALETTE for c in rgb] + [0] * (256 - 4) * 3
    pal_img.putpalette(flat)
    q = im.quantize(palette=pal_img, dither=Image.Dither.FLOYDSTEINBERG)
    return list(q.getdata())

def pack_scanlines(px_list, rot):
    out = bytearray(21120)
    for scan_y in range(480):
        base = scan_y * 44
        for px in range(176):
            if rot == 1:
                c = px_list[scan_y * 176 + px]
            elif rot == 3:
                c = px_list[(479 - scan_y) * 176 + (175 - px)]
            elif rot == 2:
                c = px_list[px * 480 + (479 - scan_y)]
            else:
                c = px_list[(175 - px) * 480 + scan_y]
            out[base + (px >> 2)] |= (c & 3) << (6 - 2 * (px & 3))
    return bytes(out)

def xor_lines(raw):
    out = bytearray(21120)
    prev = bytearray(44)
    for y in range(480):
        b = y * 44
        for i in range(44):
            v = raw[b + i]
            out[b + i] = v ^ prev[i]
            prev[i] = v
    return bytes(out)

def lz_compress(src):
    n = len(src)
    head = [-1] * 4096
    out = bytearray()
    anchor = pos = 0

    def push_len(v):
        while v >= 255:
            out.append(255)
            v -= 255
        out.append(v)

    while pos + 4 <= n:
        h = ((int.from_bytes(src[pos:pos + 4], "little") * 2654435761) >> 20) & 0xFFF
        m = head[h]
        head[h] = pos
        if m >= 0 and 1 <= pos - m <= 2048 and src[m:m + 4] == src[pos:pos + 4]:
            ml = 4
            while pos + ml < n and src[m + ml] == src[pos + ml]:
                ml += 1
            lit = pos - anchor
            ml_c = ml - 4
            out.append(((15 if lit >= 15 else lit) << 4) | (15 if ml_c >= 15 else ml_c))
            if lit >= 15:
                push_len(lit - 15)
            out.extend(src[anchor:pos])
            off = pos - m
            out.extend((off & 0xFF, (off >> 8) & 0xFF))
            if ml_c >= 15:
                push_len(ml_c - 15)
            for i in range(pos + 1, min(pos + ml, n - 3)):
                hi = ((int.from_bytes(src[i:i + 4], "little") * 2654435761) >> 20) & 0xFFF
                head[hi] = i
            pos += ml
            anchor = pos
            continue
        pos += 1
    rem = n - anchor
    if rem > 0:
        out.append((15 if rem >= 15 else rem) << 4)
        if rem >= 15:
            push_len(rem - 15)
        out.extend(src[anchor:n])
    return bytes(out)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("image", nargs="?", help="Input PNG/JPG")
    ap.add_argument("--test", action="store_true", help="Generate 4-color calibration test card")
    ap.add_argument("--rot", type=int, choices=(0, 90, 180, 270), default=0)
    args = ap.parse_args()

    rot_idx = {0: 0, 90: 1, 180: 2, 270: 3}[args.rot]
    w, h = (176, 480) if rot_idx in (1, 3) else (480, 176)
    im = make_test_card() if args.test else Image.open(args.image)
    px = quantize_bwry(im, w, h)
    comp = lz_compress(xor_lines(pack_scanlines(px, rot_idx)))
    assert len(comp) <= 12032, f"Too complex ({len(comp)} B > 12032 B)"
    payload = {
        "custom_image": {
            "data": base64.b64encode(comp).decode(),
            "compressed": True,
            "format": 2,
        }
    }
    print(f"# Compressed size: {len(comp)} / 12032 bytes")
    print(json.dumps(payload))

if __name__ == "__main__":
    main()
