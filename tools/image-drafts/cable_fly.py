"""High-to-low cable fly: remove the arrow, colour the lower chest only (no ribs)."""
import sys
sys.path.insert(0, 'tools/image-drafts'); sys.argv_out = sys.argv[1]
import numpy as np
from PIL import Image, ImageDraw
from pallof import load, Pen, NAVY
im = load('high-low-cable-fly'); c = tuple(int(v) for v in np.median(np.asarray(im)[150:300, 290:330].reshape(-1, 3), axis=0))
a = np.asarray(im).astype(float); N, C, R = np.array(NAVY, float), np.array(c, float), np.array([241, 80, 33.])
def mask(poly):
    m = Image.new('L', (4000, 2684), 0); ImageDraw.Draw(m).polygon([(x * 4, y * 4) for x, y in poly], fill=255)
    return (np.asarray(m.resize((1000, 671), Image.LANCZOS)) / 255.)[..., None]
def ink(a):                                       # 0 = outline, 1 = flat fill, whatever its colour
    return np.clip((a[..., :1] - 45) / 180, 0, 1)
def flat(a, m, col): k = ink(a); return a * (1 - m) + (N * (1 - k) + col * k) * m
a = flat(a, mask([(466, 259), (473, 273), (482, 286), (494, 293), (505, 296), (500, 300), (478, 318), (452, 318), (452, 262)]), C)
a = flat(a, mask([(468, 254), (482, 258), (500, 262), (520, 263), (537, 262), (555, 263), (572, 261), (583, 254), (583, 270), (574, 284), (560, 291), (545, 289), (537, 283), (528, 288), (510, 291), (492, 290), (480, 280)]), R)
p = Pen(Image.fromarray(np.clip(a, 0, 255).astype('uint8')))
path = [(439, 395), (453, 404), (470, 413), (490, 420), (508, 426), (530, 431), (552, 433), (574, 433), (595, 430), (615, 425), (635, 417), (652, 407)]
p.d.line([(x * 4, y * 4) for x, y in path], fill=c, width=40, joint='curve')
p.fill([(434, 390), (444, 390), (444, 402), (434, 402)], c)
p.fill([(634, 397), (665, 397), (665, 422), (634, 422)], c)
p.line([(454, 392), (451, 408), (448, 424)], 5)
p.line([(527, 409), (513, 417), (508.5, 426), (505, 438), (502.5, 452)], 5)
p.line([(509, 430), (513, 442), (517, 455)], 5)
p.line([(564, 400), (570, 418), (573, 432), (575, 446)], 5.5)
p.done().save(f'{sys.argv_out}/high-low-cable-fly.png')
