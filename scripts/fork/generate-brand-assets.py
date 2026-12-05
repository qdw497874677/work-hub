#!/usr/bin/env python3
"""生成 Work Hub 的占位品牌资源（「WH」字标），替换上游的 T3 字标/图标。

自制、无字体依赖：字形由 4 条斜杠（W）和 3 条直杠（H）拼成。要换成正式 logo 时，
改 GLYPH_* 或直接覆盖产物文件即可（产物都是普通 PNG/ICO/SVG）。
用法: python3 scripts/fork/generate-brand-assets.py            # 生成并写入各位置
依赖: Pillow。
"""
import io, os, re, subprocess, sys
from PIL import Image, ImageDraw

ROOT = subprocess.check_output(["git", "rev-parse", "--show-toplevel"]).decode().strip()
os.chdir(ROOT)

# ---------------- 字形（坐标沿用上游字标的 viewBox，布局不变）----------------
VB = (15.5309, 37.0, 94.3941, 56.96)  # x, y, w, h
X0, Y0, W_, H_ = VB
T = 11.5  # 笔画的水平厚度
Y1 = Y0 + H_
POLYS = []

def quad(x1, y1, x2, y2):
    pts = [(x1, y1), (x1 + T, y1), (x2 + T, y2), (x2, y2)]
    area = sum(pts[i][0] * pts[(i + 1) % 4][1] - pts[(i + 1) % 4][0] * pts[i][1] for i in range(4))
    return pts if area > 0 else pts[::-1]

# W
POLYS += [
    quad(X0, Y0, 25.0, Y1),
    quad(25.0, Y1, 33.27, 52.0),
    quad(33.27, 52.0, 41.54, Y1),
    quad(41.54, Y1, 51.0, Y0),
]
# H
HX1, HX2 = 68.0, X0 + W_ - T
POLYS += [
    [(HX1, Y0), (HX1 + T, Y0), (HX1 + T, Y1), (HX1, Y1)],
    [(HX2, Y0), (HX2 + T, Y0), (HX2 + T, Y1), (HX2, Y1)],
    [(HX1 + T - 0.5, 59.5), (HX2 + 0.5, 59.5), (HX2 + 0.5, 71.0), (HX1 + T - 0.5, 71.0)],
]
# 保证所有子路径同向（nonzero 填充下重叠处不会抵消）
def orient(p):
    a = sum(p[i][0] * p[(i + 1) % len(p)][1] - p[(i + 1) % len(p)][0] * p[i][1] for i in range(len(p)))
    return p if a > 0 else p[::-1]
POLYS = [orient(p) for p in POLYS]

def fmt(v): return f"{v:.2f}".rstrip("0").rstrip(".")
GLYPH_D = "".join("M" + "L".join(f"{fmt(x)} {fmt(y)}" for x, y in p) + "Z" for p in POLYS)

# ---------------- 位图 ----------------
SS = 4  # 超采样
def render_glyph(canvas, scale_box, color, rounded=None, bg=None, glyph_frac=0.56):
    """canvas: 输出边长；glyph_frac: 字标宽度占画布的比例；rounded: 圆角半径比例；bg: 背景色"""
    S = canvas * SS
    im = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    if bg is not None:
        box = scale_box if scale_box else (0, 0, S, S)
        if rounded:
            d.rounded_rectangle([box[0], box[1], box[2] - 1, box[3] - 1], radius=int((box[2] - box[0]) * rounded), fill=bg)
        else:
            d.rectangle([box[0], box[1], box[2] - 1, box[3] - 1], fill=bg)
    gw = S * glyph_frac
    k = gw / W_
    ox = (S - gw) / 2
    oy = (S - H_ * k) / 2
    for p in POLYS:
        d.polygon([((x - X0) * k + ox, (y - Y0) * k + oy) for x, y in p], fill=color)
    return im.resize((canvas, canvas), Image.LANCZOS)

def save_png(im, path):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    im.save(path, optimize=True)

def save_ico(master, path, sizes=(16, 24, 32, 48, 64, 128, 256)):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    master.save(path, format="ICO", sizes=[(s, s) for s in sizes])

def inset_box(S, frac):  # macOS 图标留白
    m = int(S * (1 - frac) / 2)
    return (m, m, S - m, S - m)

THEMES = {
    # 目录: (文件前缀, 背景色, 前景色, 产物命名)
    "prod": dict(prefix="black", web_prefix="work-hub-black", bg=(17, 17, 17, 255)),
    "dev": dict(prefix="blueprint", web_prefix="blueprint", bg=(30, 64, 175, 255)),
    "nightly": dict(prefix="nightly", web_prefix="nightly", bg=(76, 29, 149, 255)),
}
FG = (255, 255, 255, 255)

def build_theme(name, cfg):
    d = f"assets/{name}"
    bg = cfg["bg"]
    full = lambda n, frac=0.56, rounded=None: render_glyph(n, None, FG, rounded=rounded, bg=bg, glyph_frac=frac)
    # iOS / universal：满版方形，系统自己切圆角
    for kind in ("ios", "universal"):
        save_png(full(1024), f"{d}/{cfg['prefix']}-{kind}-1024.png")
    # macOS（pre-Tahoe）：留白 + 圆角
    S = 1024 * SS
    mac = render_glyph(1024, inset_box(S, 0.8), FG, rounded=0.2237, bg=bg, glyph_frac=0.46)
    save_png(mac, f"{d}/{cfg['prefix']}-macos-1024.png")
    wp = cfg["web_prefix"]
    save_png(full(180), f"{d}/{wp}-web-apple-touch-180.png")
    for n in (192, 512):
        save_png(full(n, 0.58, 0.2), f"{d}/{wp}-web-icon-{n}x{n}.png")
    for n in (16, 32):
        save_png(full(n, 0.7, 0.18), f"{d}/{wp}-web-favicon-{n}x{n}.png")
    ico_master = full(256, 0.62, 0.2)
    save_ico(ico_master, f"{d}/{wp}-web-favicon.ico")
    save_ico(ico_master, f"{d}/{wp}-windows.ico")

for name, cfg in THEMES.items():
    build_theme(name, cfg)

# 把 dev 的 web 资源同步到 apps/web/public（上游也是这么做的）
dev = THEMES["dev"]
pub = "apps/web/public"
for src, dst in [
    ("blueprint-web-apple-touch-180.png", "apple-touch-icon.png"),
    ("blueprint-web-favicon-16x16.png", "favicon-16x16.png"),
    ("blueprint-web-favicon-32x32.png", "favicon-32x32.png"),
    ("blueprint-web-favicon.ico", "favicon.ico"),
    ("blueprint-web-icon-192x192.png", "icon-192x192.png"),
    ("blueprint-web-icon-512x512.png", "icon-512x512.png"),
]:
    Image.open(f"assets/dev/{src}").save(f"{pub}/{dst}") if not src.endswith(".ico") else open(f"{pub}/{dst}", "wb").write(open(f"assets/dev/{src}", "rb").read())

# docs 站点（apps/docs）
prod_bg = THEMES["prod"]["bg"]
Image.open("assets/prod/work-hub-black-web-apple-touch-180.png").save("apps/docs/public/apple-touch-icon.png")
open("apps/docs/public/favicon.ico", "wb").write(open("assets/prod/work-hub-black-web-favicon.ico", "rb").read())

# Android（Expo / nitro）
def solid(n, color):
    return Image.new("RGBA", (n, n), color)
for nm, key in (("dev", "dev"), ("nightly", "nightly")):
    save_png(solid(432, THEMES[key]["bg"]), f"apps/mobile/assets/android-icon-background-{nm}.png")
fg432 = render_glyph(432, None, FG, glyph_frac=0.38)  # 自适应图标安全区内
save_png(fg432, "apps/mobile/assets/android-icon-foreground.png")
save_png(fg432, "apps/mobile/assets/android-icon-mark.png")
save_png(fg432, "apps/mobile-nitro/android/app/src/main/res/drawable-nodpi/ic_launcher_foreground.png")
save_png(render_glyph(96, None, FG, glyph_frac=0.72), "apps/mobile/assets/android-notification-icon.png")

# ---------------- SVG 字形 ----------------
OLD_D = re.compile(r"M33\.4509 93V47\.56H15\.5309V37H64\.3309V47\.56H46\.4109V93H33\.4509Z[^\"']*")
def swap_glyph(path):
    s = open(path, encoding="utf8").read()
    n = OLD_D.sub(GLYPH_D, s)
    if n != s:
        open(path, "w", encoding="utf8").write(n)
        return True
    return False

changed = []
for f in subprocess.check_output(["git", "ls-files"]).decode().split("\n"):
    if f and not f.startswith((".repos/", "third-party")) and f.endswith((".svg", ".tsx", ".ts", ".astro")):
        try:
            if swap_glyph(f): changed.append(f)
        except UnicodeDecodeError:
            pass
print("glyph replaced in:", *changed, sep="\n  ")
print("GLYPH_D length", len(GLYPH_D))
