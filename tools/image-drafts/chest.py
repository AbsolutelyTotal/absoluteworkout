"""Upper / mid / lower chest from ONE base figure, so only the coloured band differs."""
import io, subprocess, sys
import numpy as np
from PIL import Image, ImageDraw, ImageFilter
base = np.asarray(Image.open(io.BytesIO(subprocess.check_output(['git', 'show', '5dc19f6:assets/muscles/mid-chest.jpg']))).convert('RGB')).astype(float)
NAVY, RED, SKIN = np.array([34, 33, 88.]), np.array([236, 79, 32.]), np.array([254, 239, 229.])
r, g, b = base[..., 0], base[..., 1], base[..., 2]
ys, xs = np.mgrid[0:800, 0:800]
box = (xs > 115) & (xs < 300) & (ys > 155) & (ys < 285)
# red, and the blended pixels along its edges: how far each is from navy
red = box & (r - b > 45) & (g < 205)
k = np.clip((r - 60) / 150, 0, 1)
clean = base.copy()
clean[red] = (NAVY * (1 - k[..., None]) + SKIN * k[..., None])[red]
clean[box & (ys < 262) & (clean[..., 0] > 200) & (clean[..., 2] < 245)] = SKIN
def band(name, polys):
    m = Image.new('L', (3200, 3200), 0)
    for p in polys:
        ImageDraw.Draw(m).polygon([(x * 4, y * 4) for x, y in p], fill=255)
        ImageDraw.Draw(m).polygon([((C - x) * 4, y * 4) for x, y in p], fill=255)
    m = m.filter(ImageFilter.GaussianBlur(7)).point(lambda v: 255 if v > 120 else 0).resize((800, 800), Image.LANCZOS)
    m = (np.asarray(m) / 255.)[..., None]
    q = np.clip((clean[..., :1] - NAVY[0]) / (SKIN[0] - NAVY[0]), 0, 1)
    out = clean * (1 - m) + (NAVY * (1 - q) + RED * q) * m
    Image.fromarray(np.clip(out, 0, 255).astype('uint8')).save(f'{sys.argv[1]}/{name}.png')
C = 411
if len(sys.argv) > 2:
    im = Image.fromarray(clean.astype('uint8')).crop((110, 150, 300, 290)).resize((1140, 840), Image.LANCZOS); d = ImageDraw.Draw(im)
    for x in range(110, 300, 10): d.line([((x-110)*6, 0), ((x-110)*6, 840)], fill='#bbf'); d.text(((x-110)*6, 0), str(x), fill='red')
    for y in range(150, 290, 10): d.line([(0, (y-150)*6), (1140, (y-150)*6)], fill='#bbf'); d.text((0, (y-150)*6), str(y), fill='red')
    im.save(f'{sys.argv[1]}/chest-grid.png')
else:
    band('upper-chest', [[(147,167),(165,165),(182,168),(193,172),(199,181),(200,193),(180,190),(160,188),(140,190),(126,196),(128,186),(136,175)]])
    band('mid-chest', [[(126,196),(140,190),(160,188),(180,190),(200,193),(200,218),(180,216),(160,214),(140,212),(127,213),(124,206)]])
    band('lower-chest', [[(126,212),(140,212),(160,214),(180,216),(200,218),(200,229),(193,236),(165,241),(150,237),(136,225)]])
