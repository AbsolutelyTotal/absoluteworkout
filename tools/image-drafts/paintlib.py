from PIL import Image,ImageDraw,ImageFont,ImageFilter
import numpy as np
I='/tmp/claude-0/s/706810289501/scratchpad/w/img/'
CREAM=np.array([253,242,234.]);RED=np.array([239,74,31.])
def clean(f):
    a=np.asarray(Image.open(I+f).convert('RGB').resize((1008,672),Image.LANCZOS)).astype(float)
    bg=np.median(a[5:60,5:120].reshape(-1,3),axis=0); a=np.clip(a*CREAM/bg,0,255)
    r,g,b=a[...,0],a[...,1],a[...,2]
    red=(r>150)&(r-g>95)&(g<130); a[red]=RED
    near=(a.min(-1)>205); a[near]=CREAM
    return a
def paint(a,poly):   # supersampled, only over light skin so outlines survive
    m=Image.new('L',(4032,2688),0);ImageDraw.Draw(m).polygon([(x*4,y*4) for x,y in poly],fill=255)
    m=np.asarray(m.resize((1008,672),Image.LANCZOS))/255.
    lum=a.mean(-1)/CREAM.mean(); k=(m)[...,None]
    return a*(1-k)+(RED*lum[...,None])*k
