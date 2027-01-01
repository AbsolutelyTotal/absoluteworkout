import sys,json,base64,subprocess,concurrent.futures as cf
S='/tmp/claude-0/s/706810289501/scratchpad/w';A=__import__('os').environ['CLOUDFLARE_ACCOUNT_ID']
STYLE=("Flat silkscreen-poster illustration in exactly the same style as the reference image(s): thick heavy navy blue #2B2C6B outlines, plain cream #FDF2EA background, solid butter yellow #FBD96B gym equipment, a shirtless short-haired man with unfilled cream skin and plain shorts. "
"No muscle is coloured: his entire body is plain unfilled cream with navy outlines, no red anywhere. No shading, no gradients, no text, no labels, no other colours. Whole body and equipment visible. Show this different exercise instead of the one in the reference: ")
def gen(job):
    out,model,refs,prompt,seed=job
    cmd=['curl','-sS','-m','90',f'https://api.cloudflare.com/client/v4/accounts/{A}/ai/run/@cf/black-forest-labs/{model}','--form-string','prompt='+STYLE+prompt,'--form-string','width=1008','--form-string','height=672','--form-string',f'seed={seed}']
    if 'dev' in model: cmd+=['--form-string','steps=20']
    for i,r in enumerate(refs): cmd+=['-F',f'input_image_{i}=@{S}/img/ref-{r}.png']
    r=subprocess.run(cmd,capture_output=True,text=True)
    try:
        j=json.loads(r.stdout); open(f'{S}/img/{out}.jpg','wb').write(base64.b64decode(j['result']['image'])); return out+' ok'
    except Exception as e: return out+' FAIL '+(r.stdout or r.stderr)[:300]
if __name__=='__main__':
    jobs=json.load(open(sys.argv[1]))
    with cf.ThreadPoolExecutor(6) as p:
        for x in p.map(gen,jobs): print(x)
