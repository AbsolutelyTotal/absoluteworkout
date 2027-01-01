"""Pallof fixes, from the git originals: drop the bench, stand the tower BEHIND him
(so he is side-on to it) and run the cable from the tower to the handle."""
import subprocess, sys, io
import numpy as np
from PIL import Image, ImageDraw
REV = '5dc19f6'                                   # last commit with the original pictures
NAVY, RED, K = (27, 28, 84), (237, 84, 40), 4
def load(f):
    return Image.open(io.BytesIO(subprocess.check_output(['git', 'show', f'{REV}:assets/exercises/{f}.jpg']))).convert('RGB')
def ground(im): return tuple(int(v) for v in np.median(np.asarray(im)[15:60, 15:300].reshape(-1, 3), axis=0))
class Pen:
    def __init__(s, im): s.size = im.size; s.im = im.resize((im.width * K, im.height * K), Image.LANCZOS); s.d = ImageDraw.Draw(s.im)
    def fill(s, p, c): s.d.polygon([(x * K, y * K) for x, y in p], fill=c)
    def line(s, p, w):
        q = [(x * K, y * K) for x, y in p]; s.d.line(q, fill=NAVY, width=round(w * K), joint='curve')
        for x, y in q: r = w * K / 2; s.d.ellipse([x - r, y - r, x + r, y + r], fill=NAVY)
    def done(s): return s.im.resize(s.size, Image.LANCZOS)
def box(a, b, c, d): return [(a, b), (c, b), (c, d), (a, d)]
def put(im, t, at, c):
    a = np.asarray(t).astype(int); m = np.clip((np.abs(a - np.array(c)).max(-1) - 8) * 12, 0, 255).astype('uint8')
    im.paste(t, at, Image.fromarray(m))
out = sys.argv[1]

st = load('pallof-press'); cs = ground(st)
t = st.crop((690, 8, 900, 662)); ImageDraw.Draw(t).rectangle([0, 255, 6, 275], fill=cs)
t = t.resize((round(t.width * .86), round(t.height * .86)), Image.LANCZOS)
p = Pen(st)
p.fill([(100, 205), (408, 205), (424, 262), (438, 300), (438, 625), (100, 625)], cs)
p.fill(box(688, 0, 1000, 671), cs)
p.fill(box(300, 268, 690, 281), cs)
p.fill([(456, 267), (499, 267), (498, 282), (456, 282)], RED)
p.fill([(537, 267), (542, 267), (541, 282), (537, 282)], RED)
p.line([(447.5, 266), (450.5, 273), (452.5, 282)], 6)
p.line([(543.5, 265), (542, 274), (541, 283)], 6)
p.line([(499, 268), (497.5, 283)], 3)
p.line([(676, 205), (704, 186)], 3.5)
st = p.done(); put(st, t, (692, -48), cs)
c2 = Image.new('RGB', st.size, cs); c2.paste(st.crop((110, 0, 1000, 671)), (0, 0)); st = c2   # recentre
st.save(f'{out}/pallof-press.png')

hk = load('half-kneeling-pallof-press'); c = ground(hk); p = Pen(hk)
p.fill([(155, 215), (340, 215), (340, 393), (381, 393), (375, 402), (372, 418), (371, 434), (373, 450), (376, 462), (376, 526), (270, 526), (262, 521), (238, 525), (214, 548), (187, 554), (155, 554)], c)
p.fill(box(105, 510, 192, 527), c)
p.fill(box(466, 512, 561, 526), c)
p.fill([(619, 432), (617, 452), (614, 480), (611, 505), (610, 527), (640, 547), (1000, 547), (1000, 432)], c)
p.fill(box(690, 0, 1000, 554), c); p.fill(box(720, 540, 1000, 671), c); p.fill(box(700, 600, 1000, 671), c); p.fill(box(682, 238, 692, 256), c)
p.line([(384.5, 388), (379, 401), (376, 417), (375.5, 433), (377.5, 449), (381, 463), (383, 474)], 6.5)
p.line([(616, 430), (613.5, 445), (611.5, 462)], 6)
p.line([(679, 247), (714, 224)], 3.5)
hk = p.done(); put(hk, t, (702, -10), c)
hk.save(f'{out}/half-kneeling-pallof-press.png')
