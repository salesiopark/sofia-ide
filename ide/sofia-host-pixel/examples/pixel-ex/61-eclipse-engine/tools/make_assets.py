"""61-eclipse-engine: Steampunk Astrolabe pixel-art + OpenGL tangent-space NormalMap PNG generator.

Generates crisp albedo PNGs and matching exact tangent-space NormalMap PNGs in gfx/ using only Python stdlib.
Normal convention matches px_light.c pxl_nmap_from_rgba (flip_y=0 default, OpenGL):
  R = +right (+X), G = +up (-Y screen), B = +out (+Z).
"""
import math
import os
import struct
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
GFX = os.path.join(os.path.dirname(HERE), 'gfx')
os.makedirs(GFX, exist_ok=True)


def clamp(v, lo, hi):
    return lo if v < lo else (hi if v > hi else v)


def hash2(x, y, seed=17):
    h = (x * 374761393 + y * 668265263 + seed * 1442695041) & 0xFFFFFFFF
    h = ((h ^ (h >> 13)) * 1274126177) & 0xFFFFFFFF
    return ((h ^ (h >> 16)) & 0xFFFF) / 65535.0


def write_png(filename, w, h, rgba):
    """Write standard non-interlaced RGBA PNG (8-bit) compatible with pixel.Image & pixel.NormalMap."""
    raw = bytearray()
    stride = w * 4
    for y in range(h):
        raw.append(0)  # filter None
        row_start = y * stride
        raw.extend(rgba[row_start:row_start + stride])

    def chunk(ctype, data):
        body = ctype + data
        return struct.pack('>I', len(data)) + body + struct.pack('>I', zlib.crc32(body) & 0xFFFFFFFF)

    ihdr = struct.pack('>IIBBBBB', w, h, 8, 6, 0, 0, 0)
    png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(bytes(raw), 6)) + chunk(b'IEND', b'')
    out_path = os.path.join(GFX, filename)
    with open(out_path, 'wb') as f:
        f.write(png)
    print(f'  wrote {filename} ({w}x{h}, {len(png)} B)')


def height_to_normal_rgba(w, h, hf, alpha_mask, strength=2.6):
    """Convert heightfield hf[y*w+x] to OpenGL tangent-space RGBA normal map."""
    out = bytearray(w * h * 4)
    for y in range(h):
        ym = y - 1 if y > 0 else 0
        yp = y + 1 if y < h - 1 else h - 1
        for x in range(w):
            idx = y * w + x
            a = alpha_mask[idx]
            if a == 0:
                o = idx * 4
                out[o] = 128
                out[o + 1] = 128
                out[o + 2] = 255
                out[o + 3] = 0
                continue
            xm = x - 1 if x > 0 else 0
            xp = x + 1 if x < w - 1 else w - 1
            # Sobel-like 3x3 gradient for crisp smooth normals
            tl = hf[ym * w + xm]
            tc = hf[ym * w + x]
            tr = hf[ym * w + xp]
            ml = hf[y * w + xm]
            mr = hf[y * w + xp]
            bl = hf[yp * w + xm]
            bc = hf[yp * w + x]
            br = hf[yp * w + xp]
            dx = (tr + 2.0 * mr + br - tl - 2.0 * ml - bl) * 0.125
            dy = (bl + 2.0 * bc + br - tl - 2.0 * tc - tr) * 0.125
            # Screen +X right, +Y down -> OpenGL normal: nx = -dx, ny_gl = +dy, nz = 1
            nx = -dx * strength
            ny = dy * strength
            nz = 1.0
            inv = 1.0 / math.sqrt(nx * nx + ny * ny + nz * nz)
            nx *= inv
            ny *= inv
            nz *= inv
            o = idx * 4
            out[o] = int(clamp(round(128.0 + 127.0 * nx), 0, 255))
            out[o + 1] = int(clamp(round(128.0 + 127.0 * ny), 0, 255))
            out[o + 2] = int(clamp(round(128.0 + 127.0 * nz), 0, 255))
            out[o + 3] = a
    return out


def make_chamber():
    """400x280 steampunk astrolabe chamber backdrop (rendered at scale 2 -> 800x560)."""
    w, h = 400, 280
    cx, cy = w * 0.5, h * 0.5
    rgba = bytearray(w * h * 4)
    hf = [0.5] * (w * h)
    mask = [255] * (w * h)

    for y in range(h):
        for x in range(w):
            dx = x + 0.5 - cx
            dy = y + 0.5 - cy
            r = math.sqrt(dx * dx + dy * dy)
            ang = math.atan2(dy, dx)
            idx = y * w + x

            # Outer housing vs circular clockwork chamber (chamber radius = 128 -> 256px at scale 2)
            if r > 132.0:
                # Dark riveted gunmetal bulkhead corners
                tx = x % 24
                ty = y % 24
                seam = (tx == 0) or (ty == 0)
                bev = (tx == 1) or (ty == 1) or (tx == 23) or (ty == 23)
                riv = ((tx in (4, 20)) and (ty in (4, 20)))
                grain = (hash2(x, y, 3) - 0.5) * 0.06
                scratch = math.sin(x * 0.7 + y * 0.15 + hash2(x // 6, y, 5) * 6.28) * 0.015
                hv = 0.55 + grain * 0.3 + scratch
                cr, cg, cb = 44, 48, 58
                if seam:
                    hv = 0.12
                    cr, cg, cb = 22, 25, 32
                elif bev:
                    hv = 0.42
                    cr, cg, cb = 56, 61, 74
                elif riv:
                    hv = 0.94
                    cr, cg, cb = 96, 86, 68
                # Diagonal structural ribs in corners
                if abs(abs(dx) - abs(dy)) < 5.0 and r > 136.0:
                    hv += 0.18
                    cr, cg, cb = 68, 60, 48
            elif r > 125.0:
                # Heavy bolted outer brass rim ring
                t = (r - 125.0) / 7.0
                dome = math.sin(t * math.pi)
                hv = 0.55 + 0.42 * dome
                cr = 158 + int(36 * dome)
                cg = 118 + int(30 * dome)
                cb = 56 + int(16 * dome)
                # 24 brass bolts around the rim
                bolt_a = ((ang + math.pi) / (2.0 * math.pi)) * 24.0
                bf = abs((bolt_a - round(bolt_a)))
                if bf < 0.16 and abs(r - 128.5) < 1.9:
                    hv = 0.99
                    cr, cg, cb = 225, 192, 118
            else:
                # Interior astrolabe bronze floor with concentric brass inlays, radial scratches & etched grooves
                # Radial brushed metal texture
                radial_brush = math.sin(r * 2.1 + math.sin(ang * 12.0) * 0.6) * 0.025
                circ_brush = math.sin(ang * 48.0 + r * 0.35) * 0.018
                noise = (hash2(x, y, 11) - 0.5) * 0.04

                # Sector plates (12 radial seams + concentric plate joints)
                sec_a = ((ang + math.pi) / (2.0 * math.pi)) * 12.0
                sec_id = int(math.floor(sec_a))
                ring_id = int(r // 28.0)
                plate_tint = ((sec_id * 7 + ring_id * 13) % 5 - 2) * 3.5

                cr = 58 + plate_tint
                cg = 52 + plate_tint * 0.9
                cb = 46 + plate_tint * 0.8
                hv = 0.48 + radial_brush + circ_brush + noise * 0.4

                # Radial seam lines (12 zodiac dividers)
                ang_dist_px = abs(sec_a - round(sec_a)) * (2.0 * math.pi * r / 12.0)
                if r > 22.0 and ang_dist_px < 0.85:
                    hv = 0.16
                    cr, cg, cb = 30, 27, 24
                elif r > 22.0 and ang_dist_px < 1.85:
                    hv = 0.56
                    cr += 10
                    cg += 8
                    cb += 4

                # Concentric recessed brass track grooves (matching ring radii!)
                for gr_r, is_brass in ((36.0, True), (58.0, False), (80.0, True), (104.0, False), (122.0, True)):
                    dr = abs(r - gr_r)
                    if dr < 1.3:
                        hv = 0.18 if not is_brass else 0.72
                        if is_brass:
                            cr, cg, cb = 148, 116, 62
                        else:
                            cr, cg, cb = 32, 30, 28
                    elif dr < 2.6:
                        hv = 0.60 if is_brass else 0.40
                        if is_brass:
                            cr, cg, cb = 104, 84, 52

                # Degree tick marks along r=114..120
                if 114.0 <= r <= 120.0:
                    tick = ((ang + math.pi) / (2.0 * math.pi)) * 72.0
                    td = abs(tick - round(tick))
                    major = (int(round(tick)) % 6 == 0)
                    if td < (0.18 if major else 0.11) and (major or r >= 116.5):
                        hv = 0.78
                        cr, cg, cb = 172, 138, 76

                # Subtle recessed gear relief silhouette etched into floor at 4 diagonal quadrants
                for qx, qy in ((-62, -48), (62, -48), (-62, 48), (62, 48)):
                    qdx = dx - qx
                    qdy = dy - qy
                    qr = math.sqrt(qdx * qdx + qdy * qdy)
                    if 10.0 < qr < 21.0:
                        qa = math.atan2(qdy, qdx)
                        tooth = math.sin(qa * 10.0)
                        if qr < 17.5 + tooth * 1.8:
                            hv -= 0.10
                            cr -= 8
                            cg -= 7
                            cb -= 5

                # Rivet studs at plate corners
                for rr in (46.0, 69.0, 92.0, 112.0):
                    if abs(r - rr) < 1.4:
                        ra = ((ang + math.pi) / (2.0 * math.pi)) * 24.0
                        if abs(ra - round(ra)) < 0.10:
                            hv = 0.88
                            cr, cg, cb = 165, 134, 78

                # Central reactor sunken socket bay (r <= 24)
                if r < 24.0:
                    t = r / 24.0
                    hv = 0.15 + 0.55 * (t * t)
                    cr = 34 + int(32 * t)
                    cg = 46 + int(36 * t)
                    cb = 58 + int(30 * t)
                    if 19.5 < r < 23.0:
                        hv = 0.84
                        cr, cg, cb = 166, 130, 68

            # Subtle per-pixel micro-noise for metallic grit
            g = (hash2(x, y, 29) - 0.5) * 9.0
            o = idx * 4
            rgba[o] = int(clamp(round(cr + g), 0, 255))
            rgba[o + 1] = int(clamp(round(cg + g), 0, 255))
            rgba[o + 2] = int(clamp(round(cb + g), 0, 255))
            rgba[o + 3] = 255
            hf[idx] = clamp(hv, 0.0, 1.0)

    nrgba = height_to_normal_rgba(w, h, hf, mask, strength=3.4)
    write_png('chamber.png', w, h, rgba)
    write_png('chamber_n.png', w, h, nrgba)


def make_gear(filename, nfilename, size, teeth, spokes, base_rgb, rim_rgb):
    """Generate an ornate beveled steampunk gear + exact tangent-space normal map."""
    w = h = size
    cx = cy = size * 0.5
    outer_r = size * 0.47
    root_r = size * 0.37
    inner_r = size * 0.29
    hub_r = size * 0.15
    hole_r = size * 0.065

    rgba = bytearray(w * h * 4)
    hf = [0.0] * (w * h)
    mask = [0] * (w * h)

    for y in range(h):
        for x in range(w):
            dx = x + 0.5 - cx
            dy = y + 0.5 - cy
            r = math.sqrt(dx * dx + dy * dy)
            ang = math.atan2(dy, dx)
            idx = y * w + x

            # Trapezoidal gear tooth profile
            phase = ((ang + math.pi) / (2.0 * math.pi)) * teeth
            frac = abs((phase - math.floor(phase)) - 0.5) * 2.0  # 0 at tooth center, 1 at valley
            tooth_profile = clamp((0.62 - frac) / 0.24, 0.0, 1.0)
            max_r = root_r + (outer_r - root_r) * tooth_profile

            inside = False
            hv = 0.0
            col = base_rgb

            if r <= max_r and r >= hole_r:
                if r >= inner_r:
                    inside = True
                    # Outer toothed rim with raised bevel ridge
                    dist_outer = max_r - r
                    dist_inner = r - inner_r
                    edge = min(dist_outer, dist_inner)
                    bev = clamp(edge / max(1.8, size * 0.045), 0.0, 1.0)
                    hv = 0.35 + 0.52 * bev
                    col = rim_rgb if r > root_r - 1.2 else base_rgb
                    # Rivets around gear face
                    if abs(r - (inner_r + root_r) * 0.5) < max(1.2, size * 0.03):
                        rp = ((ang + math.pi) / (2.0 * math.pi)) * spokes
                        if abs(rp - round(rp)) < 0.14:
                            hv = 0.98
                            col = (min(255, rim_rgb[0] + 30), min(255, rim_rgb[1] + 25), min(255, rim_rgb[2] + 15))
                elif r <= hub_r:
                    inside = True
                    edge = min(hub_r - r, r - hole_r)
                    bev = clamp(edge / max(1.6, size * 0.04), 0.0, 1.0)
                    hv = 0.45 + 0.50 * bev
                    col = rim_rgb
                else:
                    # Spokes connecting hub to inner rim
                    sp_a = ((ang + math.pi) / (2.0 * math.pi)) * spokes
                    sp_dist = abs(sp_a - round(sp_a)) * (2.0 * math.pi * r / spokes)
                    half_w = max(2.2, size * 0.055)
                    if sp_dist <= half_w:
                        inside = True
                        bev = clamp((half_w - sp_dist) / max(1.2, half_w * 0.45), 0.0, 1.0)
                        hv = 0.30 + 0.48 * bev
                        col = (int(base_rgb[0] * 0.88), int(base_rgb[1] * 0.86), int(base_rgb[2] * 0.84))

            if inside:
                # Brushed concentric sheen + subtle scratch
                brush = math.sin(r * 2.4 + ang * 3.0) * 0.025 + (hash2(x, y, size) - 0.5) * 0.03
                hv = clamp(hv + brush, 0.05, 1.0)
                mask[idx] = 255
                hf[idx] = hv
                o = idx * 4
                g = (hash2(x, y, size + 7) - 0.5) * 10.0
                rgba[o] = int(clamp(round(col[0] + g), 0, 255))
                rgba[o + 1] = int(clamp(round(col[1] + g), 0, 255))
                rgba[o + 2] = int(clamp(round(col[2] + g), 0, 255))
                rgba[o + 3] = 255

    nrgba = height_to_normal_rgba(w, h, hf, mask, strength=3.6)
    write_png(filename, w, h, rgba)
    write_png(nfilename, w, h, nrgba)


def make_orb(filename, nfilename, size, core_rgb, mid_rgb, rim_rgb, faceted=True):
    """Generate a glowing crystal energy orb (Solar or Lunar) or machined metal ball + dome/faceted normal map."""
    w = h = size
    cx = cy = size * 0.5
    rad = size * 0.46
    rgba = bytearray(w * h * 4)
    nrgba = bytearray(w * h * 4)

    for y in range(h):
        for x in range(w):
            dx = x + 0.5 - cx
            dy = y + 0.5 - cy
            d = math.sqrt(dx * dx + dy * dy)
            idx = y * w + x
            o = idx * 4
            if d > rad:
                nrgba[o] = 128
                nrgba[o + 1] = 128
                nrgba[o + 2] = 255
                nrgba[o + 3] = 0
                continue
            u = dx / rad
            v = dy / rad
            t = d / rad
            nz = math.sqrt(max(0.02, 1.0 - u * u - v * v))
            nx = u
            ny_gl = -v  # OpenGL +Y up

            if faceted:
                # 8-fold crystalline facet modulation on top of dome normal!
                ang = math.atan2(dy, dx)
                f_ang = round(ang / (math.pi / 4.0)) * (math.pi / 4.0)
                if t > 0.34:
                    nx = nx * 0.55 + math.cos(f_ang) * 0.55
                    ny_gl = ny_gl * 0.55 - math.sin(f_ang) * 0.55
                # Brass filigree equator ring around crystal
                if abs(t - 0.84) < 0.11:
                    cr, cg, cb = rim_rgb
                elif t < 0.38:
                    cr, cg, cb = core_rgb
                else:
                    k = clamp((t - 0.38) / 0.46, 0.0, 1.0)
                    cr = core_rgb[0] * (1 - k) + mid_rgb[0] * k
                    cg = core_rgb[1] * (1 - k) + mid_rgb[1] * k
                    cb = core_rgb[2] * (1 - k) + mid_rgb[2] * k
            else:
                # Machined metallic sphere with engraved equatorial seam & tiny rivets
                ang = math.atan2(dy, dx)
                seam = abs(dy) < 0.9 or abs(dx) < 0.9
                k = clamp(t * 0.9, 0.0, 1.0)
                cr = core_rgb[0] * (1 - k) + mid_rgb[0] * k
                cg = core_rgb[1] * (1 - k) + mid_rgb[1] * k
                cb = core_rgb[2] * (1 - k) + mid_rgb[2] * k
                if seam and t > 0.25:
                    cr *= 0.72
                    cg *= 0.72
                    cb *= 0.72
                    nz *= 0.8
                if t > 0.84:
                    cr, cg, cb = rim_rgb

            inv = 1.0 / math.sqrt(nx * nx + ny_gl * ny_gl + nz * nz)
            nx *= inv
            ny_gl *= inv
            nz *= inv
            g = (hash2(x, y, size + 31) - 0.5) * 6.0
            rgba[o] = int(clamp(round(cr + g), 0, 255))
            rgba[o + 1] = int(clamp(round(cg + g), 0, 255))
            rgba[o + 2] = int(clamp(round(cb + g), 0, 255))
            rgba[o + 3] = 255

            nrgba[o] = int(clamp(round(128.0 + 127.0 * nx), 0, 255))
            nrgba[o + 1] = int(clamp(round(128.0 + 127.0 * ny_gl), 0, 255))
            nrgba[o + 2] = int(clamp(round(128.0 + 127.0 * nz), 0, 255))
            nrgba[o + 3] = 255

    write_png(filename, w, h, rgba)
    write_png(nfilename, w, h, nrgba)


def make_hex_ingot():
    """18x18 hexagonal beveled copper ingot (matches 6-gon setHitPolygon!) + normal map."""
    w = h = 18
    cx = cy = 9.0
    rad = 8.4
    rgba = bytearray(w * h * 4)
    hf = [0.0] * (w * h)
    mask = [0] * (w * h)

    # Distance to regular hexagon (flat top/bottom)
    for y in range(h):
        for x in range(w):
            px = abs(x + 0.5 - cx)
            py = abs(y + 0.5 - cy)
            # Hex SDF: max(py * 2 / sqrt(3), (px + py / sqrt(3))) <= rad
            hex_d = max(py * 1.1547, px + py * 0.57735)
            idx = y * w + x
            if hex_d <= rad:
                mask[idx] = 255
                edge = rad - hex_d
                bev = clamp(edge / 2.6, 0.0, 1.0)
                hv = 0.28 + 0.60 * bev
                cr, cg, cb = 188, 108, 62
                if edge < 2.2:
                    cr, cg, cb = 218, 146, 86
                # Recessed center stamp
                r = math.sqrt((x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2)
                if 2.2 < r < 3.6:
                    hv -= 0.16
                    cr, cg, cb = 128, 68, 38
                elif r <= 2.2:
                    hv = 0.92
                    cr, cg, cb = 232, 178, 106
                hf[idx] = clamp(hv, 0.0, 1.0)
                o = idx * 4
                g = (hash2(x, y, 77) - 0.5) * 8.0
                rgba[o] = int(clamp(round(cr + g), 0, 255))
                rgba[o + 1] = int(clamp(round(cg + g), 0, 255))
                rgba[o + 2] = int(clamp(round(cb + g), 0, 255))
                rgba[o + 3] = 255

    nrgba = height_to_normal_rgba(w, h, hf, mask, strength=3.4)
    write_png('block_copper.png', w, h, rgba)
    write_png('block_copper_n.png', w, h, nrgba)


def make_reactor():
    """64x64 central Eclipse Reactor core frame with brass iris petals & normal map."""
    w = h = 64
    cx = cy = 32.0
    rgba = bytearray(w * h * 4)
    hf = [0.0] * (w * h)
    mask = [0] * (w * h)

    for y in range(h):
        for x in range(w):
            dx = x + 0.5 - cx
            dy = y + 0.5 - cy
            r = math.sqrt(dx * dx + dy * dy)
            ang = math.atan2(dy, dx)
            idx = y * w + x
            if r > 31.0:
                continue
            mask[idx] = 255
            if r > 22.0:
                # Ornate outer brass bezel with 8 riveted clasps
                t = (r - 22.0) / 9.0
                dome = math.sin(t * math.pi)
                hv = 0.45 + 0.50 * dome
                cr = 176 + int(42 * dome)
                cg = 132 + int(34 * dome)
                cb = 64 + int(18 * dome)
                ca = ((ang + math.pi) / (2.0 * math.pi)) * 8.0
                if abs(ca - round(ca)) < 0.16 and 24.5 < r < 29.0:
                    hv = 0.99
                    cr, cg, cb = 242, 206, 128
            elif r > 15.0:
                # Recessed iris turbine blades
                blade = math.sin(ang * 12.0 + r * 0.25)
                hv = 0.32 + 0.25 * blade
                cr = 64 + int(32 * blade)
                cg = 88 + int(36 * blade)
                cb = 112 + int(36 * blade)
            else:
                # Inner glowing energy core well
                t = r / 15.0
                hv = 0.90 - 0.55 * t * t
                cr = int(255 * (1 - 0.45 * t))
                cg = int(238 * (1 - 0.25 * t))
                cb = int(175 + 75 * t)
            hf[idx] = clamp(hv, 0.0, 1.0)
            o = idx * 4
            rgba[o] = int(clamp(round(cr), 0, 255))
            rgba[o + 1] = int(clamp(round(cg), 0, 255))
            rgba[o + 2] = int(clamp(round(cb), 0, 255))
            rgba[o + 3] = 255

    nrgba = height_to_normal_rgba(w, h, hf, mask, strength=3.5)
    write_png('reactor.png', w, h, rgba)
    write_png('reactor_n.png', w, h, nrgba)


if __name__ == '__main__':
    print('Generating 61-eclipse-engine steampunk art & normal maps...')
    make_chamber()
    make_gear('gear_big.png', 'gear_big_n.png', 96, 18, 6, (152, 114, 58), (194, 152, 82))
    make_gear('gear_med.png', 'gear_med_n.png', 48, 12, 4, (178, 130, 66), (222, 174, 96))
    make_gear('gear_small.png', 'gear_small_n.png', 28, 10, 4, (124, 134, 150), (168, 180, 198))
    make_orb('orb_solar.png', 'orb_solar_n.png', 20, (255, 246, 185), (255, 168, 42), (218, 162, 72), faceted=True)
    make_orb('orb_lunar.png', 'orb_lunar_n.png', 20, (232, 252, 255), (68, 214, 255), (170, 206, 228), faceted=True)
    make_orb('ball_brass.png', 'ball_brass_n.png', 16, (238, 198, 112), (168, 124, 58), (112, 80, 38), faceted=False)
    make_orb('ball_iron.png', 'ball_iron_n.png', 14, (156, 168, 186), (86, 94, 110), (54, 60, 72), faceted=False)
    make_hex_ingot()
    make_reactor()
    print('Done!')
