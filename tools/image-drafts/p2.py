import sys;sys.path.insert(0,'/tmp/claude-0/s/706810289501/scratchpad/w')
from paintlib import *
app0=np.asarray(Image.open('/home/user/absoluteworkout/assets/exercises/lat-pulldown.jpg').convert('RGB')).astype(float)
def med(m): return np.median(app0[m],axis=0)
r,g,b=app0[...,0],app0[...,1],app0[...,2]
RED=med((r>200)&(g<110)&(b<80));YEL=med((r>220)&(g>190)&(b<140));CREAM=med((r>245)&(g>230)&(b>215));NAVY=med((r<60)&(g<60)&(b>70)&(b<120))
print('app red/yellow/cream/navy',RED,YEL,CREAM,NAVY)
def base(f):
    """Every pixel = navy blended toward one flat colour, so the palette is the app's exactly."""
    a=np.asarray(Image.open(I+f).convert('RGB').resize((1008,672),Image.LANCZOS)).astype(float)
    bg=np.median(a[5:60,5:120].reshape(-1,3),axis=0)
    r,g,b=a[...,0],a[...,1],a[...,2]; mx=a.max(-1)+1
    isred=(r-b>50)&(g/mx<.62)
    isyel=(~isred)&(b/mx<.66)&(r>b)&(mx>90)
    def t(ref,ch): return np.clip((a[...,ch]-30)/(ref-30),0,1)
    k=np.where(isred,np.clip((r-60)/110,0,1),np.where(isyel,t(215,0),t(bg[0],0)))
    k=np.clip((k-.12)/.76,0,1)[...,None]
    fill=np.where(isyel[...,None],YEL,CREAM)
    return NAVY*(1-k)+fill*k
def paint(a,polys):
    for P in polys:
        m=Image.new('L',(4032,2688),0);ImageDraw.Draw(m).polygon([(x*4,y*4) for x,y in P],fill=255)
        m=m.filter(ImageFilter.GaussianBlur(14)).point(lambda v:255 if v>115 else 0).resize((1008,672),Image.LANCZOS)
        m=(np.asarray(m)/255.)[...,None]
        k=np.clip((a[...,:1]-NAVY[0])/(CREAM[0]-NAVY[0]),0,1)
        a=a*(1-m)+(NAVY*(1-k)+RED*k)*m
    return a
z=lambda P:[(380+x/4,100+y/4) for x,y in P]
L=[(424,198),(446,211),(470,213),(490,220),(504,236),(504,262),(492,278),(476,290),(462,287),(455,268),(436,232)]
pb=base('s-pullup.jpg');w=pb[150:275,430:586];w[w[...,0]>70]=CREAM
pull=paint(pb,[L,[(1016-x,y) for x,y in L]])
curl=paint(base('r-curl.jpg'),[z([(225,262),(262,285),(292,330),(293,372),(282,435),(262,445),(200,455),(150,475),(108,505),(104,440),(125,370),(165,300)]),
  z([(742,290),(805,290),(822,325),(872,375),(876,405),(848,470),(838,520),(800,540),(735,470),(762,410),(764,360)])])
dead=paint(base('t-dl-9b.jpg'),[
 [(588,214),(625,202),(662,226),(684,268),(684,296),(668,304),(652,283),(630,287),(604,272),(588,244)],
 [(645,294),(622,318),(600,350),(582,375),(556,369),(574,335),(596,306),(620,297)],
 [(656,300),(672,314),(660,330),(650,354),(628,381),(594,372),(612,350),(628,322)]])
app=Image.open('/home/user/absoluteworkout/assets/exercises/lat-pulldown.jpg').convert('RGB').resize((1008,676)).crop((0,0,1008,672))
import glob
ft=ImageFont.truetype([f for f in glob.glob('/usr/share/fonts/**/*.ttf',recursive=True) if 'Sans-Bold.ttf' in f][0],38)
L=[('Already in your app, for comparison',app),('1. Pull-up: lats',pull),('2. Dumbbell curl: biceps',curl),('3. Deadlift: glutes + hamstrings',dead)]
im=Image.new('RGB',(1048,len(L)*760+20),'white');d=ImageDraw.Draw(im)
for i,(t,p) in enumerate(L):
    if not isinstance(p,Image.Image): p=Image.fromarray(np.clip(p,0,255).astype('uint8'));p.save(I+'final-'+['','pull-up','db-curl','deadlift'][i]+'.png')
    d.text((20,20+i*760),t,fill='#22232e',font=ft);im.paste(p,(20,76+i*760))
im.save(I+'../batch-1.png')
