/* 制作包节点：资产节点（pack-assets）、分镜节点（pack-shots）、合并节点（pack-merge）。
 * 每条资产 / 镜头背后是一个隐藏的普通画布节点（packHidden），生成、排队、断线恢复都沿用画布原有机制。
 * 资产定稿图按编号写入制作包「画布资产」，镜头定稿视频写入「分镜视频」，合并结果写入「成片」（关联了文件夹时）。 */
(function(){
'use strict';
const TYPES=new Set(['pack-assets','pack-shots','pack-merge','pack-board']);
const DIRS={assets:'画布资产',shots:'分镜视频',final:'成片',boards:'故事板'};
const IMG_RES=['1k','2k','4k'];
const H3_RES=['360P','416P','480P','540P','640P','720P','768P','832P','928P','1024P','1080P'];
const H3_RATIOS=['16:9','9:16','1:1','4:3','3:4','3:2','2:3','21:9'];
const API_RES=['','480p','720p','1080p'];
// H3-tela 本地模型目录：制作包节点直接调用现有 durable generation 通道，不经过 ComfyUI。
let packTelaConfig=null, packTelaConfigPromise=null;
function loadPackTelaConfig(){if(packTelaConfig)return Promise.resolve(packTelaConfig);if(packTelaConfigPromise)return packTelaConfigPromise;packTelaConfigPromise=fetch('/api/tela/canvas/config',{cache:'no-store'}).then(r=>{if(!r.ok)throw new Error('H3-tela Studio 未连接');return r.json();}).then(d=>{if(d.ok===false)throw new Error(d.detail||d.error||'H3-tela Studio 未连接');packTelaConfig=d;window.dispatchEvent(new Event('feihou-pack-models-updated'));return d;}).catch(()=>null).finally(()=>{packTelaConfigPromise=null;});return packTelaConfigPromise;}
const telaItems=kind=>(packTelaConfig?.checkpoints||[]).filter(x=>{if(!x||!x.path||x.bad)return false;const v=String(x.name||'')+' '+String(x.path||'');return kind==='image'?/(image_pruned|h3[-_]image)/i.test(v):/(ref2va_pruned_int8|ref2va|fl2va_pruned_int8|fl2va)/i.test(v);}).map(x=>{const v=String(x.name||'')+' '+String(x.path||'');const family=kind==='image'?'H3 Image（图片生成）':(/(ref2va_pruned_int8|ref2va)/i.test(v)?'Ref2VA（全能参考）':'FL2VA（首尾帧）');return {key:'tela::'+x.path,provider:'tela',name:x.path,label:'H3-tela · '+family+' · '+(x.name||x.path.split(/[\\/]/).pop()),rank:0};});
const isTelaKey=k=>String(k||'').startsWith('tela::');
const telaPath=k=>isTelaKey(k)?String(k).slice(6):'';
const TELA_MP_OPTS=[{key:'2',label:'2 MP'},{key:'4',label:'4 MP'},{key:'8',label:'8 MP'},{key:'16',label:'16 MP'}];
const TELA_SIDE_OPTS=[480,544,640,736,864,1088].map(v=>({key:String(v),label:`${v}px`}));
const TELA_STEPS_OPTS=[2,3,4,5,6,8,10,12,16,20].map(v=>({key:String(v),label:`${v} 步`}));
const TELA_LUP_SCALE_OPTS=[1.25,1.5,2].map(v=>({key:String(v),label:`${v}×`}));
const TELA_STRENGTH_OPTS=[0.5,0.6,0.7,0.8,0.9,1,1.1,1.2,1.5,2].map(v=>({key:String(v),label:String(v.toFixed(1))}));
const TELA_WINDOW_FRAMES=[61,81,101,121,141].map(v=>({key:String(v),label:`${v} 帧`}));
const TELA_WINDOW_OVERLAP=[9,19,29,39].map(v=>({key:String(v),label:`${v} 帧`}));
function telaLoraOptions(){
    const list=[...(packTelaConfig?.loras||[]),...(packTelaConfig?.loras_more||[])].filter(x=>x&&x.file);
    const seen=new Set();return [{key:'',label:'不加载 LoRA'},...list.filter(x=>{if(seen.has(x.file))return false;seen.add(x.file);return true;}).map(x=>({key:x.file,label:x.name||String(x.file).split(/[\\/]/).pop()}))];
}
function telaLatentUpscalerOptions(){
    const list=(packTelaConfig?.latent_upscalers||[]).filter(x=>x&&x.file);
    return [{key:'',label:list.length?'选择 H3 Latent 放大模型':'未检测到 H3 Latent 放大模型'},...list.map(x=>({key:x.file,label:x.name||String(x.file).split(/[\\/]/).pop()}))];
}
function isPikaFlexLora(file){return /pika_h3_flex_ref2va_v1_bf16\.safetensors/i.test(String(file||''));}
function telaImagePackControls(scope,v={},row=false){
    const a=row?'data-pk-row':'data-pk-batch',follow=row?{follow:true,followLabel:'跟随批量'}:{};
    return `<label>H3 像素${selectHtml(`${a}="telaMP"`,TELA_MP_OPTS,String(v.telaMP??4),follow)}</label>
        <label>图片 LoRA${selectHtml(`${a}="telaLora"`,row?telaLoraOptions().slice(1):telaLoraOptions(),v.telaLora??'',follow)}</label>
        <label>LoRA 强度${selectHtml(`${a}="telaLoraStrength"`,TELA_STRENGTH_OPTS,String(v.telaLoraStrength??1),follow)}</label>`;
}
function telaVideoPackControls(scope,v={},row=false){
    const a=row?'data-pk-row':'data-pk-batch',bool=row?'data-pk-row-bool':'data-pk-batch-bool',follow=row?{follow:true,followLabel:'跟随批量'}:{};
    const win=v.telaWindowEnabled!==false,split=!!v.telaLupEnabled,pika=isPikaFlexLora(v.telaLora),lupOpts=telaLatentUpscalerOptions();
    const selectedLup=v.telaLupModel||lupOpts.find(x=>x.key)?.key||'';
    const splitUnavailable=!pika||lupOpts.length<2;
    return `<label>短边${selectHtml(`${a}="telaSide"`,TELA_SIDE_OPTS,String(v.telaSide??640),follow)}</label>
        <label>视频 LoRA${selectHtml(`${a}="telaLora"`,row?telaLoraOptions().slice(1):telaLoraOptions(),v.telaLora??'',follow)}</label>
        <label>LoRA 强度${selectHtml(`${a}="telaLoraStrength"`,TELA_STRENGTH_OPTS,String(v.telaLoraStrength??1),follow)}</label>
        ${pika?(split?`<span class="pk-note">Pika Flex K6：一采 5 步 + 二采 1 步（总计 6 步）</span>`:`<span class="pk-note">Pika Flex 使用专用 K6 sigma：总计 6 步</span>`):`<label>总步数${selectHtml(`${a}="telaSteps"`,TELA_STEPS_OPTS,String(v.telaSteps??5),follow)}</label>`}
        <label class="pk-check" title="使用 Studio 的 Latent Upscaler，把 Pika Flex 的 6 步 K6 sigma 按 5+1 分段续采。"><input type="checkbox" ${bool}="telaLupEnabled" ${split?'checked':''} ${splitUnavailable&&!split?'disabled':''}>Pika 6 步二采（5+1）</label>
        ${split?`<label>Latent 放大模型${selectHtml(`${a}="telaLupModel"`,lupOpts,selectedLup,follow)}</label>
        <label>放大倍数${selectHtml(`${a}="telaLupScale"`,TELA_LUP_SCALE_OPTS,String(v.telaLupScale??1.5),follow)}</label>
        ${win?'<span class="pk-note">长视频窗口化与分段二采不能同时使用；请关闭窗口化或缩短到单窗口。</span>':''}`:!pika?'<span class="pk-note">选择 Pika Flex LoRA 后可启用 5+1 分段二采。</span>':lupOpts.length<2?'<span class="pk-note">Studio 模型目录未检测到 H3 Latent 放大模型。</span>':''}
        <label class="pk-check" title="超过窗口帧数时启用分窗生成；这不是镜头间接续。"><input type="checkbox" ${bool}="telaWindowEnabled" ${win?'checked':''} ${split&&!win?'disabled':''}>长视频窗口化</label>
        <label>窗口帧数${selectHtml(`${a}="telaWindowFrames"`,TELA_WINDOW_FRAMES,String(v.telaWindowFrames??141),follow)}</label>
        <label>重叠帧数${selectHtml(`${a}="telaWindowOverlap"`,TELA_WINDOW_OVERLAP,String(v.telaWindowOverlap??39),follow)}</label>`;
}
const H3='h3';
// H3 Turbo V2：Remix 0.7 + ref2va 1.1 加速的本地 ComfyUI 图（Remix-Easy-H3-V2.json），节点编号与 Turbo 相同，
// 分镜节点的接续、参考图、故事板引导等逻辑两者共用；各自一个隐藏模板节点保存模型设置。
const H3V2='h3v2';
const isH3Engine=e=>e===H3||e===H3V2;
loadPackTelaConfig();
window.addEventListener('feihou-pack-models-updated',()=>{try{render();}catch(_){}});
const runs=new Map();       // node id -> {stop}
// 视频卡片：平时显示第一帧缩略图；鼠标移上去静音循环播放，移开就停（只播当前这一个，不会几十个视频同时拉流）；
// 点击（缩略图或正在播放的视频）放大播放，下面带生成参数。
(()=>{
    let cur=null;
    const stop=()=>{if(!cur)return;try{cur.v.pause();cur.v.removeAttribute('src');cur.v.load();}catch(_){}cur.v.remove();cur.box.classList.remove('is-hoverplay');cur=null;};
    document.addEventListener('mouseover',e=>{
        const t=e.target.closest?.('.pk-box [data-pk-view][data-kind="video"]:not(.pk-hoverplay):not(.pk-play)');
        if(!t){return;}
        if(cur&&cur.src===t.dataset.pkView&&cur.box.isConnected&&cur.box.contains(t))return;
        stop();
        const box=t.closest('.pk-box');if(!box)return;
        const v=document.createElement('video');
        v.className='pk-hoverplay';v.src=t.dataset.pkView;v.muted=true;v.loop=true;v.playsInline=true;v.autoplay=true;v.preload='auto';
        v.dataset.pkView=t.dataset.pkView;v.dataset.kind='video';v.title='点击放大播放';
        try{v.style.objectFit=getComputedStyle(t).objectFit||'contain';}catch(_){}
        box.appendChild(v);box.classList.add('is-hoverplay');
        v.play().catch(()=>{});
        cur={v,box,src:t.dataset.pkView};
    });
    document.addEventListener('mouseout',e=>{if(!cur)return;const to=e.relatedTarget;if(to&&cur.box.isConnected&&cur.box.contains(to))return;stop();});
    window.addEventListener('blur',stop);
})();
const picked=new Map();     // 分镜节点 id -> 勾选的镜头 id（只在本次页面里，不存档）
const pickedOf=node=>{let s=picked.get(node.id);if(!s){s=new Set();picked.set(node.id,s);}return s;};
const pickMode=new Set();   // 处在「批量选择」状态的节点 id（分镜 / 资产 / 故事板）：这时卡片上才显示复选框
const pickCount=node=>[...pickedOf(node)].filter(id=>rowById(node,id)).length;
// 卡片左上角的复选框（只在批量选择状态下出现）
const pickBox=(node,row)=>pickMode.has(node.id)?`<label class="pk-pick" title="勾选后点右上角「一键运行」只运行勾选的"><input type="checkbox" data-pk-pick-row ${pickedOf(node).has(row.id)?'checked':''}></label>`:'';
// 工具栏：平时一个「批量选择」，进入后换成「全选 / 反选 / 取消」
const pickButtons=node=>pickMode.has(node.id)
    ?`<button type="button" data-pk="pick-all" title="勾选全部">全选</button><button type="button" data-pk="pick-invert" title="勾选的取消、没勾的勾上">反选</button><button type="button" data-pk="pick-exit" title="退出批量选择，清空勾选">取消</button>`
    :`<button type="button" data-pk="pick-mode" title="勾选一部分，再点「一键运行」只运行勾选的">批量选择</button>`;
// 「一键运行」按钮上的文字：批量选择时显示已选数量
const runLabel=(node,idle)=>pickMode.has(node.id)?`${idle}（已选 ${pickCount(node)}）`:idle;
// 生成中节点会频繁重绘（轮询进度、上传进度），重绘正好发生在按下和松开鼠标之间时，按钮已被换成新元素，
// 浏览器不触发 click，表现为「重新生成」等按钮有时点了没反应。这里记住按下的是哪个节点、哪一格、哪个按钮，
// 松开后浏览器没触发 click、而鼠标下仍是同一个按钮（重绘出来的新元素），就补点一次。
(()=>{
    const keyOf=el=>{const b=el?.closest?.('[data-pk]');if(!b)return '';const pack=b.closest('[data-pack]')?.dataset.pack||'';const row=b.closest('[data-row]')?.dataset.row||'';return pack+'|'+row+'|'+b.dataset.pk+'|'+(b.closest('[data-clip]')?.dataset.clip||'')+'|'+(b.dataset.url||'');};
    let down=null,released=null;
    document.addEventListener('pointerdown',e=>{down=e.button===0?{key:keyOf(e.target),el:e.target.closest?.('[data-pk]'),x:e.clientX,y:e.clientY,clicked:false}:null;if(down&&!down.key)down=null;},true);
    // click 在 pointerup 之后才触发：按下中和刚松开的那次都要能标记上（以前松开时就清空了记录，
    // 正常点击也被当成「没点到」再补一次，点了会重绘的按钮（如「跳过」）等于点了两次、看起来没反应）。
    document.addEventListener('click',e=>{const k=keyOf(e.target);for(const g of [down,released])if(g&&k===g.key)g.clicked=true;},true);
    document.addEventListener('pointerup',e=>{
        const d=down;down=null;released=d;
        if(!d||e.button!==0||Math.hypot(e.clientX-d.x,e.clientY-d.y)>8)return;
        setTimeout(()=>{
            if(d.clicked)return;                         // 浏览器已正常触发
            const now=document.elementFromPoint(e.clientX,e.clientY)?.closest?.('[data-pk]');
            if(!now||now===d.el||now.disabled||keyOf(now)!==d.key)return;   // 同一个元素没触发说明是被禁用或别的原因，不补
            now.click();
        },0);
    },true);
})();
const saving=new Set();     // `${nodeId}|${rowId}`
// 列表滚动位置按画布和节点记到本机（localStorage），刷新页面、重新打开项目都能回到原来的位置。
const listScroll=(()=>{
    const key=()=>'pk-scroll:'+(typeof canvasId!=='undefined'?canvasId:'');
    let cache=null,timer=0;
    const load=()=>{if(cache)return cache;try{cache=JSON.parse(localStorage.getItem(key())||'{}')||{};}catch(_){cache={};}return cache;};
    return {
        get(id){return load()[id];},
        set(id,v){load()[id]=Math.round(Number(v)||0);clearTimeout(timer);timer=setTimeout(()=>{try{localStorage.setItem(key(),JSON.stringify(cache));}catch(_){}},300);},
    };
})();
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const later=fn=>setTimeout(fn,0);

function isPackNode(n){return Boolean(n&&TYPES.has(n.type));}
function byId(id){return nodes.find(n=>n.id===id);}
function childOf(row){return row?.childId?byId(row.childId):null;}
function rowById(node,id){return (node.rows||[]).find(r=>r.id===id);}
function packLinked(node){return Boolean(node.pack?.pack_id);}
function upstream(node,type){
    const ids=new Set((canvas?.connections||[]).filter(c=>c.to===node.id).map(c=>c.from));
    return nodes.filter(n=>ids.has(n.id)&&n.type===type);
}
function downstream(node,type){
    const ids=new Set((canvas?.connections||[]).filter(c=>c.from===node.id).map(c=>c.to));
    return nodes.filter(n=>ids.has(n.id)&&n.type===type);
}
function nextId(node,prefix,width=0){
    const used=new Set((node.rows||[]).map(r=>r.id));
    for(let i=1;;i++){const id=prefix+(width?String(i).padStart(width,'0'):i);if(!used.has(id))return id;}
}
async function api(path,body){
    const r=await fetch('/api/canvas-agent/pack/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body||{})});
    const data=await r.json().catch(()=>({}));
    if(!r.ok)throw new Error(typeof data.detail==='string'?data.detail:'操作失败（HTTP '+r.status+'）');
    return data;
}
async function uploadFiles(files){
    const form=new FormData();files.forEach(f=>form.append('files',f,f.name||'media'));
    const r=await fetch('/api/ai/upload',{method:'POST',body:form});
    if(!r.ok)throw new Error((await r.text())||'上传失败');
    const data=await r.json();
    return (data.files||[]).map((f,i)=>({...f,kind:f.kind||mediaKindForItem({...f,name:files[i]?.name})}));
}
function pickFiles(accept,multiple=false){
    return new Promise(resolve=>{
        const input=document.createElement('input');input.type='file';input.accept=accept;input.multiple=multiple;
        input.onchange=()=>resolve(Array.from(input.files||[]));
        input.click();
    });
}
function mediaHistory(child){
    const seen=new Set(),out=[];
    // uploadedMedia：用户自己上传的结果（分镜「上传视频」），H3 和普通视频镜头都能用。
    const list=[...(isH3Child(child)?(smartMinimaxSelectedSegment(child)?.results||[]):[...(child?.images||[]),...(child?.mediaHistory||[])]),...(child?.uploadedMedia||[])];
    for(const m of list){if(!m?.url||seen.has(m.url))continue;seen.add(m.url);out.push(m);}
    return out;
}
function latestOf(child){
    if(isH3Child(child))return smartMinimaxSelectedSegment(child)?.result||mediaHistory(child)[0]||null;
    return child?.images?.find(m=>m?.url)||null;
}
function chosenMedia(row){return mediaHistory(childOf(row)).find(m=>m.url===row.chosenUrl)||null;}
function isH3Child(c){return Boolean(c&&(c.remixEasyH3||c.remixEasyH3Turbo));}
function installTelaDurablePreviewBridge(){
    const original=window.applyDurableJobProgress;
    if(typeof original!=='function'){setTimeout(installTelaDurablePreviewBridge,25);return;}
    if(original.__feihouTelaPreviewBridge)return;
    const bridged=function(node,job){
        if(!node?.telaCanvasPreview||!job)return original.apply(this,arguments);
        const hadFrames=Array.isArray(node.remixPreviewFrames)&&node.remixPreviewFrames.some(Boolean);
        const before=`${node.remixProgress}|${node.remixProgressMessage}|${node.remixPreviewUrl}|${hadFrames}`;
        const sameJob=node.remixProgressJobId===job.id;
        if(!sameJob){
            node.remixProgressJobId=job.id;
            node.remixProgress=null;
            node.remixPreviewUrl='';
            node.remixPreviewFrames=[];
        }
        const value=Number(job.progress);
        node.remixProgress=job.progress!==undefined&&job.progress!==null&&Number.isFinite(value)?Math.max(0,Math.min(1,value)):null;
        node.remixProgressMessage=String(job.progress_message||job.message||'H3-tela 采样中');
        if(job.preview_url){
            const version=Number(job.preview_updated_at||job.updated_at||Date.now());
            node.remixPreviewUrl=`${job.preview_url}${job.preview_url.includes('?')?'&':'?'}v=${encodeURIComponent(version)}`;
        }
        node.remixPreviewFrames=Array.isArray(job.preview_frames)?job.preview_frames.map(x=>String(x||'')):[];
        node.remixPreviewRate=Number(job.preview_rate)||8;
        return before!==`${node.remixProgress}|${node.remixProgressMessage}|${node.remixPreviewUrl}|${node.remixPreviewFrames.some(Boolean)}`;
    };
    bridged.__feihouTelaPreviewBridge=true;
    window.applyDurableJobProgress=bridged;
}
// canvas-pack-nodes.js loads before durable-canvas.js in the Studio page.
setTimeout(installTelaDurablePreviewBridge,0);
// H3 镜头在画布重新打开后 running 会是 false，但后台任务仍在跑（pendingTasks 还在），同样算生成中。
function busy(row){const c=childOf(row);return Boolean(c&&(isH3Child(c)?(c.running||smartNodeInFlight(c)||(c.remixProgressJobId&&activeSmartTaskPolls.has(c.remixProgressJobId))):smartNodeInFlight(c)));}
function rowDone(node,row){
    if(!row.chosenUrl)return false;
    if(row.kind==='locked')return true;
    return packLinked(node)?row.savedUrl===row.chosenUrl:true;
}
function workRows(node){return (node.rows||[]).filter(r=>r.kind!=='locked');}
function dirtyRows(node){return packLinked(node)?workRows(node).filter(r=>r.fromPack&&(r.prompt||'')!==(r.savedPrompt||'')):[];}

/* ---------- models ---------- */
// Same names and order as the image / video generation nodes (previewModelName + sortPreviewModels + one entry per model family).
function modelItems(providers,listOf){
    const many=providers.length>1;
    return providers.flatMap(p=>{
        let list=[];try{list=listOf(p);}catch(_){list=[];}
        list=list.filter(m=>typeof m==='string');
        try{list=compactPreviewModels(sortPreviewModels(list,p.id),p.id,'');}catch(_){}
        return list.map(name=>{
            let label=name,aliases=[];
            try{label=window.previewModelName?.(name,p.id)||name;}catch(_){}
            try{const f=previewModelFamily(name,p.id);if(f)aliases=Object.values(f.routes).map(r=>p.id+'::'+r);}catch(_){}
            return {key:p.id+'::'+name,provider:p.id,name,label:many?`${label} · ${p.name||p.id}`:label,aliases,rank:(window.previewModelRank?.(label))??2};
        });
    });
}
/* 每一行都要模型列表，排序和命名很耗时：接口配置没变时直接复用（最多 10 秒，语言切换等也会在 10 秒内刷新）。 */
const modelCache={};
function cachedModelItems(kind,providers,listOf){
    let sig='';
    try{sig=providers.map(p=>p.id+'='+(p.name||'')+'='+JSON.stringify(kind==='image'?(p.image_models||[]):(p.video_models||[]))).join('|');}catch(_){sig=String(Math.random());}
    const hit=modelCache[kind],now=Date.now();
    if(hit&&hit.sig===sig&&now-hit.at<10000)return hit.value;
    const value=modelItems(providers,listOf);
    modelCache[kind]={sig,at:now,value};
    return value;
}
function imageModels(){
    let providers=[];try{providers=imageProviders();}catch(_){providers=(apiProviders||[]).filter(p=>(p.image_models||[]).length);}
    return [...cachedModelItems('image',providers,p=>{try{return providerImageModels(p.id);}catch(_){return p.image_models||[];}}),...telaItems('image')];
}
/* 按存下来的模型编号找模型：同一模型的几个版本（如文生 / 图生 / 多模态）在列表里合成一项，编号用其中一个版本，
   其余记作别名。列表排序变了（例如重新进入项目）编号会换成另一个版本，以前存的就成了别名——别名也要认，
   否则生成时会误报「这个视频模型已不可用」。 */
function findModel(list,key){
    if(!key)return null;
    return list.find(x=>x.key===key)||list.find(x=>(x.aliases||[]).includes(key))||null;
}
// 生成前用：查不到时清掉模型列表缓存重新算一次（刚进入项目时，模型目录可能还没加载完，缓存里是旧的合并结果）。
function resolveModel(kind,key){
    const get=()=>kind==='image'?imageModels():videoModels();
    let m=findModel(get(),key);
    if(!m&&key){modelCache[kind]=null;m=findModel(get(),key);}
    return m;
}
function videoModels(){
    let providers=[];try{providers=videoApiProviders();}catch(_){}
    return [...cachedModelItems('video',providers,p=>{try{return providerVideoModels(p.id);}catch(_){return p.video_models||[];}}),...telaItems('video')];
}
function engineOptions(node){
    const f=node.format||'any';
    const list=[];
    list.push({key:H3,label:'H3 Turbo（本地 ComfyUI）'});   // always first: the Remix Easy H3 Turbo (v7) graph
    list.push({key:H3V2,label:'H3 Turbo V2（本地 ComfyUI · Ref2V / Remix 0.7）'});
    list.push(...videoModels());
    return list;
}
/* 每一行的下拉框平时只放「当前选中」一项（另放一个看不见的最长选项撑住宽度），点开或键盘聚焦时才填入全部选项。
   几十行 × 几个下拉框 × 几十个模型，原来会生成几千个 <option>，让整个画布的样式计算和排版都变慢。 */
const LAZY_SELECT_MIN=5;
const lazyOptionSets=new Map(),lazyOptionIds=new Map();
function lazyOptionsId(html){
    let id=lazyOptionIds.get(html);
    if(!id){id='o'+lazyOptionIds.size;lazyOptionIds.set(html,id);lazyOptionSets.set(id,html);}
    return id;
}
function fillLazySelect(sel){
    const id=sel?.dataset?.pkLazy;
    if(!id||!lazyOptionSets.has(id))return;
    const value=sel.value,current=sel.options[sel.selectedIndex];
    const keep=current&&current.dataset.pkUnavailable!==undefined?current.outerHTML:'';
    sel.innerHTML=lazyOptionSets.get(id);
    if(keep)sel.insertAdjacentHTML('afterbegin',keep);
    sel.value=value;
    delete sel.dataset.pkLazy;
}
for(const ev of ['mousedown','focusin','keydown','touchstart'])document.addEventListener(ev,e=>{const sel=e.target?.closest?.('select[data-pk-lazy]');if(sel)fillLazySelect(sel);},true);
function selectHtml(attr,list,value,{follow=false,followLabel='跟随批量',label=x=>x.label??x,key=x=>x.key??x}={}){
    const keys=list.map(key);
    // A stored route of a model family (e.g. its image-to-image id) selects that family's entry.
    if(value&&!keys.includes(value)){const hit=list.find(x=>(x.aliases||[]).includes(value));if(hit)value=key(hit);}
    if(list.length>=LAZY_SELECT_MIN&&/data-pk-row=/.test(attr)){
        const full=(follow?`<option value="">${esc(followLabel)}</option>`:'')+list.map(x=>`<option value="${esc(key(x))}">${esc(label(x))}</option>`).join('');
        let current;
        if(value&&!keys.includes(value))current=`<option value="${esc(value)}" selected data-pk-unavailable>${esc(String(value).split('::').pop())}（不可用）</option>`;
        else if(value){const x=list.find(y=>key(y)===value);current=`<option value="${esc(value)}" selected>${esc(label(x))}</option>`;}
        else if(follow)current=`<option value="" selected>${esc(followLabel)}</option>`;
        else current=`<option value="${esc(key(list[0]))}" selected>${esc(label(list[0]))}</option>`;
        const width=t=>[...t].reduce((n,c)=>n+(c.charCodeAt(0)>255?2:1),0);
        const widest=[follow?followLabel:'',...list.map(x=>String(label(x)))].reduce((a,b)=>width(b)>width(a)?b:a,'');
        return `<select ${attr} data-pk-lazy="${lazyOptionsId(full)}">${current}<option disabled hidden>${esc(widest)}</option></select>`;
    }
    let out=(follow?`<option value="" ${value?'':'selected'}>${esc(followLabel)}</option>`:'')+list.map(x=>`<option value="${esc(key(x))}" ${key(x)===value?'selected':''}>${esc(label(x))}</option>`).join('');
    if(value&&!keys.includes(value))out=`<option value="${esc(value)}" selected>${esc(String(value).split('::').pop())}（不可用）</option>`+out;
    if(!list.length&&!follow&&!value)out='<option value="">没有可用选项</option>';
    return `<select ${attr}>${out}</select>`;
}

/* ---------- asset images available to shots ---------- */
function assetImages(shotsNode){
    const map=new Map();
    for(const an of upstream(shotsNode,'pack-assets')){
        for(const r of an.rows||[]){
            const c=childOf(r);
            const img=r.kind==='locked'?c?.images?.[0]:chosenMedia(r);
            const voiceAudio=r.voiceAudio?.url?{...r.voiceAudio,kind:'audio',voiceMode:r.voiceAudio.voiceMode==='fully_copy'?'fully_copy':'reference'}:null;
            if(!map.has(r.id))map.set(r.id,img?.url?{img,row:r,node:an,voiceAudio}:{row:r,node:an,voiceAudio,missing:true});
        }
    }
    return map;
}

/* ---------- saving chosen media into the pack folder ---------- */
let boardSaveSupported=null;   // 旧版后台不认识「故事板」目录：重启客户端前不往制作包里写宫格图，免得写进「画布资产」
function syncSaves(node){
    if(!packLinked(node))return;
    const isBoard=node.type==='pack-board';
    if(isBoard&&boardSaveSupported!==true){
        if(boardSaveSupported===null){boardSaveSupported=false;fetch('/api/canvas-agent/pack/caps').then(r=>r.ok?r.json():{}).then(d=>{boardSaveSupported=Boolean(d?.boards);if(boardSaveSupported&&nodes.includes(node))render();}).catch(()=>{});}
        return;
    }
    const dir=node.type==='pack-assets'?'assets':isBoard?'boards':'shots';
    for(const row of workRows(node)){
        if(!row.chosenUrl||row.chosenUrl===row.savedUrl)continue;
        if(row.saveError&&row.saveErrorUrl===row.chosenUrl)continue;   // failed once for this choice: no retry loop
        const key=node.id+'|'+row.id;
        if(saving.has(key))continue;
        saving.add(key);
        const url=row.chosenUrl;
        later(async()=>{
            try{
                if(isBoard){const meta=row.genMeta?.[url];if(meta){row.genGrid=meta.grid;row.genStyle=meta.style;}}
                const d=await api('asset-save',{pack_id:node.pack.pack_id,asset_id:isBoard?boardFileId(row):row.id,url,dir});
                row.savedUrl=url;row.savedPath=d.path||'';row.saveWarning=d.warning||'';row.saveError='';
            }catch(e){row.saveError=e.message||String(e);row.saveErrorUrl=url;}
            finally{saving.delete(key);if(nodes.includes(node))render();scheduleSave();}
        });
    }
}
function syncRows(node){
    let changed=false;
    for(const row of node.rows||[]){
        const c=childOf(row);
        if(!c)continue;
        // Older builds marked a cancelled pack H3 row as backgroundGeneration.
        // Release that stale foreground lock once when this canvas is reopened.
        if(c.packHidden&&c.backgroundGeneration&&!c._packCancelReleased){
            c._packCancelReleased=true;
            later(()=>{if(nodes.includes(c)&&c.backgroundGeneration)cancelSmartPackWaiting(c);});
        }
        c.x=node.x;c.y=node.y;
        if(row.kind==='locked')continue;
        const latest=latestOf(c)?.url||'';
        if(!row.pinned&&latest&&latest!==row.chosenUrl){row.chosenUrl=latest;changed=true;}
        if(row.chosenUrl&&!mediaHistory(c).some(m=>m.url===row.chosenUrl)){row.chosenUrl=latest;changed=true;}
    }
    syncSaves(node);
    const all=workRows(node),done=all.length>0&&all.every(r=>rowDone(node,r));
    if(done&&!node.allDone){
        node.allDone=true;changed=true;
        const what=node.type==='pack-assets'?'资产':node.type==='pack-board'?'故事板':'镜头';
        const where=packLinked(node)?`，已按编号写入制作包「${node.type==='pack-assets'?DIRS.assets:node.type==='pack-board'?DIRS.boards:DIRS.shots}」`:'';
        later(()=>toast(`「${node.pack?.title||node.customTitle||what}」全部${what}已定稿${where}`));
    }else if(!done&&node.allDone){node.allDone=false;changed=true;}
    if(changed)later(()=>scheduleSave());
}

/* ---------- shared bits ---------- */
/* 「重新载入」：重新读取关联制作包里的页面（外部 Agent 可能改过页面），只更新文字内容，已生成的图片 / 视频和生成状态都保留。 */
const reloading=new Set();
function reloadButton(node){
    if(!packLinked(node))return '';
    const busyNow=reloading.has(node.id);
    return `<button type="button" data-pk="reload-pack" ${busyNow?'disabled':''} title="重新读取关联的制作包页面，资产、故事板、分镜节点一起和页面同步：更新提示词等文字，页面里删掉的镜头一并删除；其余已生成的图片、视频和生成状态保留">${busyNow?'载入中…':'重新载入'}</button>`;
}
function linkBar(node){
    if(packLinked(node))return `<span class="pk-folder" title="${esc(node.pack.folder||'')}">📁 ${esc(node.pack.name||'制作包')}</span>`;
    return '<button type="button" data-pk="link" title="选择制作包文件夹：定稿文件会写进这个文件夹，提示词可写回 HTML">关联文件夹</button>';
}
/* 不加 loading=lazy / decoding=async：画布每次重绘都会重建这些 <img>，异步解码或懒加载会先画出一帧空白，看起来就是「闪一下」。
   缩略图很小，同步解码（且已在内存缓存里）重建时不会闪。
   性能：节点里的图片和视频一律显示缩略图（/api/media-preview 生成的小 webp，视频取一帧），不放原图、不建 <video>。
   原图 2K/4K、几十个视频同时解码时，缩小画布会让浏览器卡死。点缩略图仍然打开原图 / 播放原视频。 */
function thumbUrl(m,w){
    try{const u=smartMediaPreviewUrl(m,w);return u&&u!==m.url&&u.startsWith('/api/media-preview')?u:'';}catch(_){return '';}
}
function thumbImg(m,w,{cls='',view=true}={}){
    const kind=mediaKindForItem(m),t=thumbUrl(m,w);
    const viewAttr=view?` data-pk-view="${esc(m.url)}" data-kind="${kind==='video'?'video':'image'}"`:'';
    if(kind==='video'){
        if(!t)return `<video class="${cls}" src="${esc(m.url)}" muted preload="none" playsinline${viewAttr}></video>`;
        return `<img class="${cls} pk-vthumb" src="${esc(t)}" alt="" draggable="false"${viewAttr} onerror="this.onerror=null;this.replaceWith(Object.assign(document.createElement('span'),{className:'pk-empty',textContent:'🎬 视频'}))">`;
    }
    return `<img class="${cls}" src="${esc(t||m.url)}" data-orig="${esc(m.url)}" alt="" draggable="false"${viewAttr} onerror="if(this.src!==this.dataset.orig){this.onerror=null;this.src=this.dataset.orig}">`;
}
function mediaTag(m,cls=''){
    if(!m?.url)return '';
    const kind=mediaKindForItem(m);
    if(kind==='video'){
        // 成片也只放缩略图，点开再播放：分镜多时几十个 <video preload="metadata"> 同时拉流会把后端和画布拖死。
        return `${thumbImg(m,cls==='pk-final'?768:640,{cls})}<span class="pk-play" data-pk-view="${esc(m.url)}" data-kind="video">▶</span>`;
    }
    if(kind==='audio')return `<span class="pk-audio ${cls}">♪ ${esc(m.name||'音频')}</span>`;
    return thumbImg(m,640,{cls});
}
function candsHtml(row){
    const list=mediaHistory(childOf(row)).slice(0,8);
    if(!list.length)return '';
    return `<div class="pk-cands" title="点缩略图选择定稿">${list.map(m=>`<span class="pk-cand-wrap"><button type="button" class="pk-cand ${m.url===row.chosenUrl?'on':''}" data-pk-pick="${esc(m.url)}" title="${m.url===row.chosenUrl?'当前定稿':'选这个作为定稿'}">${thumbImg(m,200,{view:false})}</button><button type="button" class="pk-cand-del" data-pk="del-cand" data-url="${esc(m.url)}" title="删除这条历史记录（不删电脑上的文件，Ctrl+Z 可撤销）">×</button></span>`).join('')}</div>`;
}
/* 删除某一条历史结果：只从这一格的候选里去掉，不删电脑上的文件；删的是当前定稿就改选剩下的第一个。Ctrl+Z 可撤销。 */
function removeCandidate(node,row,url){
    const c=childOf(row);
    if(!c||!url)return;
    if(busy(row)){toast('正在生成，等生成完再删历史记录');return;}
    const isChosen=row.chosenUrl===url,left=mediaHistory(c).filter(m=>m.url!==url).length;
    const tip=isChosen?(left?'这是当前定稿，删除后会改用剩下的第一条作为定稿。':'这是这一格唯一的结果，删除后这一格会变回「未生成」。'):'';
    if(!confirm(`删除 ${row.id} 的这条历史记录？\n\n${tip?tip+'\n':''}只从画布里去掉，电脑上的文件不会删除；删错了可以按 Ctrl+Z 撤销。`))return;
    pushUndo();
    const drop=a=>Array.isArray(a)?a.filter(m=>m?.url!==url):a;
    c.images=drop(c.images);c.mediaHistory=drop(c.mediaHistory);c.uploadedMedia=drop(c.uploadedMedia);
    if(isH3Child(c)){
        for(const seg of c.minimaxSegments||c.segments||[]){if(!seg)continue;seg.results=drop(seg.results);if(seg.result?.url===url)seg.result=(seg.results||[])[0]||null;}
        const seg=smartMinimaxSelectedSegment(c);
        if(seg){seg.results=drop(seg.results);if(seg.result?.url===url)seg.result=(seg.results||[])[0]||null;}
    }
    if(row.chosenUrl===url){
        const next=mediaHistory(c)[0]||null;
        row.chosenUrl=next?.url||'';
        row.savedUrl=next?(next.packFile||!packLinked(node)?next.url:''):'';
        row.pinned=false;row.saveError='';
    }
    render();scheduleSave();
    toast(row.chosenUrl?'已删除这条历史记录（Ctrl+Z 可撤销）':'已删除，这一格没有结果了（Ctrl+Z 可撤销）');
}
function fileState(node,row,dirName){
    let out='';
    if(row.saveError)out=`<div class="pk-file err">写入失败：${esc(row.saveError)}</div>`;
    else if(row.chosenUrl&&packLinked(node)&&node.type==='pack-board'&&boardSaveSupported===false)out='<div class="pk-file">✓ 已定稿（重启客户端后会按「镜号_宫格数_画风」写入制作包「故事板」文件夹）</div>';
    else if(row.chosenUrl&&packLinked(node))out=row.savedUrl===row.chosenUrl?`<div class="pk-file ok">✓ 已定稿，写入 ${esc(row.savedPath||dirName+'/'+row.id)}</div>`:'<div class="pk-file">正在写入制作包…</div>';
    else if(row.chosenUrl)out='<div class="pk-file ok">✓ 已定稿</div>';
    if(row.saveWarning)out+=`<div class="pk-file err">${esc(row.saveWarning)}</div>`;
    if(row.error&&!busy(row)&&!window.FeihouGenStatus)out+=`<div class="pk-file err">${esc(row.error)}</div>`;
    return out;
}
function boxHtml(row,extra=''){
    const c=childOf(row);
    const m=row.kind==='locked'?c?.images?.[0]:chosenMedia(row);
    const b=busy(row);
    let progress='';
    if(b&&(isH3Child(c)||c?.telaCanvasPreview)){
        // 本地 H3：显示采样预览画面（动画帧由 durable-canvas 轮播）、进度条和百分比。
        const v=Number(c.remixProgress),has=Number.isFinite(v)&&c.remixProgress!==null&&c.remixProgress!==undefined;
        const pct=has?Math.round(Math.max(0,Math.min(1,v))*100):0;
        const msg=String(c.remixProgressMessage||'').trim();
        progress=has?`${msg&&msg!=='采样中'?msg+' · ':''}${pct}%`:(msg||'生成中…');
        const frames=(c.remixPreviewFrames||[]).filter(Boolean);
        // Tela preview_url is always the native MP4 endpoint, but FeiHou may expose it
        // through a query-style media URL whose path does not end in .mp4. Do not
        // infer its media type from the URL suffix; the node type is authoritative.
        const telaVideoUrl=c.telaCanvasPreview?String(c.remixPreviewUrl||''):'';
        const live=telaVideoUrl||frames[0]||c.remixPreviewUrl||'';
        const nativeTelaVideo=Boolean(telaVideoUrl);
        const view=live?(nativeTelaVideo
            ? `<video class="pk-live pk-live-video" src="${esc(live)}" autoplay muted loop playsinline preload="auto" aria-label="H3-tela 采样预览"></video>`
            : `<img class="pk-live" ${frames.length?`data-remix-anim="${esc(c.id)}"`:''} src="${esc(live)}" alt="采样预览">`)
            :window.FeihouGenStatus?window.FeihouGenStatus.loadingHtml('正在采样',''):`<div class="pk-empty">${esc(progress)}</div>`;
        const bar=`<div class="pk-prog${has?'':' is-indeterminate'}"><i style="width:${has?pct:30}%"></i></div>`;
        return `<div class="pk-box is-busy ${extra}">${view}<span class="pk-busy pk-busy-h3">${esc(progress)}</span>${bar}</div>`;
    }
    if(row.queued&&!b){
        return `<div class="pk-box is-queued ${extra}"><div class="pk-queue-state"><i data-lucide="clock-3" aria-hidden="true"></i><strong>等待执行</strong><span>已加入队列，前面的任务完成后自动开始</span><b>排队中</b></div></div>`;
    }
    const gs=window.FeihouGenStatus;
    // 生成失败：报错留在镜头框里，直到这一条重新生成。
    const errHtml=!b&&!row.queued&&row.error&&gs?gs.errorHtml(row.error,{strip:Boolean(m?.url),hint:''}):'';
    // 提交前在上传参考图：显示「正在上传参考图 3/8 · 45%」（进度由 durable-canvas 写到子节点上）。
    const upload=b?String(c?.durableUploadMessage||'').trim():'';
    const uploaded=b&&!upload?String(c?.durableUploadDone||'').trim():'';
    // 还在排队等名额（没提交）显示「排队中」；已经提交到上游才显示「生成中」。
    const queueMsg=b&&!upload?String(c?.durableQueueMessage||'').trim().replace(/^排队中[，,]?\s*/,''):'';
    const queuing=b&&!upload&&Boolean(String(c?.durableQueueMessage||'').trim());
    const inner=b?(upload?(gs?(gs.uploadHtml?gs.uploadHtml(upload):gs.loadingHtml(upload,'参考图传完后自动提交生成')):`<div class="pk-empty">${esc(upload)}</div>`):queuing?(gs?gs.loadingHtml('排队中',queueMsg||'轮到后自动提交生成'):`<div class="pk-empty">排队中 ${esc(queueMsg)}</div>`):gs?gs.loadingHtml('生成中',uploaded):`<div class="pk-empty">${esc(progress||'生成中…')}</div>`):m?.url?mediaTag(m):errHtml?'':`<div class="pk-empty">${row.queued?'排队中':'未生成'}</div>`;
    const badge=row.queued&&!b?'<span class="pk-busy">排队中</span>':'';
    return `<div class="pk-box ${b?'is-busy':''} ${errHtml?'has-error':''} ${extra}">${inner}${errHtml}${badge}</div>`;
}
function fitToggle(node){
    if(node.type==='pack-merge')return '';
    // Nothing to expand when everything already fits in the default 8-row height.
    if((node.rows||[]).length<=FIT_ROWS&&node.fit!=='manual')return '';
    const open=node.fit==='expanded';
    return `<button type="button" data-pk="fit" title="${open?'收起到 8 条内容的高度':'向下展开，显示全部内容（宽度不变）'}">${open?'▴ 收起':'▾ 展开全部'}</button>`;
}
function bar(node,{title,summary,params,actions}){
    return `<div class="pk-bar"><div class="pk-top"><div class="pk-sum"><b>${esc(node.displayTitle||title||node.pack?.title||node.title||'')}</b><span>${summary}</span></div><div class="pk-acts-top">${actions}</div></div><div class="pk-params">${params}</div></div>`;
}
function pkAction(action,label,icon,extra=''){
    return `<button type="button" class="pk-action" data-pk="${action}" ${extra}><i data-lucide="${icon}" aria-hidden="true"></i><span>${label}</span></button>`;
}

/* ================= 资产节点 ================= */
function assetEffective(node,row){
    const o=row?.override||{},b=node.batch||{};
    return {model:o.model||b.model||'',ratio:o.ratio||b.ratio||'16:9',resolution:o.resolution||b.resolution||'2k',quality:o.quality||b.quality||'auto',telaMP:o.telaMP??b.telaMP??4,telaLora:o.telaLora??b.telaLora??'',telaLoraStrength:o.telaLoraStrength??b.telaLoraStrength??1};
}
/* 画质（API 站 GPT Image 2.6 / 2.5 的 quality）：批量里总显示；单条只在本条模型支持时显示。 */
const QUALITY_OPTS=()=>window.FEIHOU_IMAGE_QUALITY_OPTIONS||[{key:'auto',label:'自动'}];
function modelSupportsQuality(key){const [p,...rest]=String(key||'').split('::');return Boolean(window.feihouImageSupportsQuality?.(p,rest.join('::')));}
function withQuality(settings,quality){if(settings&&quality&&quality!=='auto')settings.quality=quality;return settings;}
function qualityBatchHtml(node){
    const b=node.batch||{};
    const ok=modelSupportsQuality(b.model);
    return `<label title="${ok?'API 站 GPT Image 的画质；越高越清晰、越贵':'当前批量模型没有画质选项，选了也按模型默认画质；GPT Image 2.6 / 2.5 Flare、Sunburst 和 2.6 低价版可以选'}">画质${selectHtml('data-pk-batch="quality"',QUALITY_OPTS(),b.quality||'auto')}</label>`;
}
function qualityRowHtml(node,row,model){
    if(!modelSupportsQuality(model))return '';
    return selectHtml('data-pk-row="quality" title="本条的画质"',QUALITY_OPTS(),row.override?.quality||'',{follow:true,followLabel:'跟随批量画质'});
}
function assetRunSettings(node,row){
    const e=assetEffective(node,row);
    if(isTelaKey(e.model)){const path=telaPath(e.model);if(!path)throw new Error('没有可用的 H3-tela 图片模型');return {engine:'tela',apiKind:'image',provider_id:'tela',model:path,telaImageCheckpoint:path,telaImageAspect:e.ratio||'16:9',telaImageMP:Number(e.telaMP)||4,telaImageLora:e.telaLora||'',telaLoraStrength:Number(e.telaLoraStrength??1),count:1,ratio:e.ratio||'16:9',resolution:e.resolution||'2k'};}
    const m=resolveModel('image',e.model);
    if(!m)throw new Error('请先选择生图模型（API 设置里需要至少一个生图模型）');
    return withQuality(htmlAssetSettings({id:row.id,ratio:e.ratio,resolution:e.resolution},{provider:m.provider,name:m.name},e.ratio,e.resolution),e.quality);
}
function assetVoiceHtml(row){
    const audio=row.voiceAudio?.url?row.voiceAudio:null;
    const mode=audio?.voiceMode==='fully_copy'?'fully_copy':'reference';
    return '<div class="pk-use pk-voice-ref">♪ 角色音频：'+(audio?esc(audio.name||'已绑定音频'):'未绑定')+' <button type="button" class="pk-mini" data-pk="voice-upload" title="'+(audio?'更换音频':'绑定音频')+'">'+(audio?'更换音频':'＋ 绑定音频')+'</button>'+(audio?'<label class="pk-voice-mode">模式 <select data-pk-field="voiceMode" title="选择 H3 对这段音频的使用方式"><option value="reference" '+(mode==='reference'?'selected':'')+'>参考音频（只参考音色）</option><option value="fully_copy" '+(mode==='fully_copy'?'selected':'')+'>固定音频（完整复用原录音）</option></select></label><button type="button" class="pk-mini" data-pk="voice-clear" title="解除音频绑定">移除</button>':'')+'</div>';
}
function assetRowHtml(node,row){
    const del=`<button type="button" class="pk-x" data-pk="del-row" title="删除这一条">×</button>`;
    const idInput=`<input class="pk-idin" data-pk-field="id" value="${esc(row.id)}" title="资产编号，例如 P3" spellcheck="false">`;
    const name=`<input class="pk-name" data-pk-field="name" value="${esc(row.name)}" placeholder="资产名称" spellcheck="false">`;
    if(row.kind==='locked'){
        return `<div class="pk-row is-locked" data-row="${esc(row.id)}"><div class="pk-left"><div class="pk-head">${idInput}${name}${del}</div>${row.use?`<div class="pk-use">${esc(row.use)}</div>`:''}${assetVoiceHtml(row)}<div class="pk-note">用户提供的参考图，已锁定，不需要生成。</div><div class="pk-acts pk-left-acts">${pkAction('replace-image','替换图片','upload')}</div></div><div class="pk-right">${boxHtml(row)}<div class="pk-file ok">✓ 用户参考图</div></div></div>`;
    }
    const o=row.override||{};
    const dirty=row.fromPack&&packLinked(node)&&(row.prompt||'')!==(row.savedPrompt||'');
    const refs=`<input class="pk-refs" data-pk-field="refs" value="${esc((row.referenceIds||[]).join(', '))}" placeholder="引用的资产，如 P1, P2" title="生成时作为参考图的资产编号，按顺序；提示词里用 @P1 这样的写法指代" spellcheck="false">`;
    const b=busy(row);
    return `<div class="pk-row" data-row="${esc(row.id)}">
      <div class="pk-left"><div class="pk-head">${pickBox(node,row)}${idInput}${name}${refs}${del}</div>${row.use?`<div class="pk-use">${esc(row.use)}</div>`:''}${assetVoiceHtml(row)}
        <textarea class="pk-prompt" data-pk-field="prompt" spellcheck="false" placeholder="写这张资产图的中文提示词；引用别的资产用 @P1">${esc(row.prompt)}</textarea>
        <div class="pk-dirty" ${dirty?'':'hidden'}>已修改，还没保存到 HTML</div></div>
      <div class="pk-right">${boxHtml(row)}
        <div class="pk-set pk-asset-set">
          ${selectHtml('data-pk-row="model" title="本条的生图模型"',imageModels(),o.model||'',{follow:true})}
          ${selectHtml('data-pk-row="ratio" title="本条的比例"',[...new Set(Object.values(API_RATIO_VALUES).filter(Boolean))],o.ratio||'',{follow:true})}
          ${isTelaKey(assetEffective(node,row).model)?telaImagePackControls('row',assetEffective(node,row),true):selectHtml('data-pk-row="resolution" title="本条的分辨率"',IMG_RES,o.resolution||'',{follow:true,label:v=>v.toUpperCase()})}
          ${isTelaKey(assetEffective(node,row).model)?'':qualityRowHtml(node,row,assetEffective(node,row).model)}
        </div>
        <div class="pk-acts">${pkAction('run',mediaHistory(childOf(row)).length?'重新生成':'生成',mediaHistory(childOf(row)).length?'refresh-cw':'sparkles',b?'disabled':'')}${pkAction('replace-image','上传图片','upload',b?'disabled':'')}${b&&smartCanCancelWaiting(childOf(row))?pkAction('cancel','取消','x'):''}</div>
        ${candsHtml(row)}${fileState(node,row,DIRS.assets)}
      </div></div>`;
}
function assetsBody(node){
    syncRows(node);
    const all=workRows(node),done=all.filter(r=>rowDone(node,r)).length,b=node.batch||{};
    const running=runs.has(node.id),dirty=dirtyRows(node).length;
    const params=`<label>模型${selectHtml('data-pk-batch="model"',imageModels(),b.model||'')}</label>
        <label>比例${selectHtml('data-pk-batch="ratio"',[...new Set(Object.values(API_RATIO_VALUES).filter(Boolean))],b.ratio||'16:9')}</label>
        ${isTelaKey(b.model)?telaImagePackControls('batch',b):`<label>分辨率${selectHtml('data-pk-batch="resolution"',IMG_RES,b.resolution||'2k',{label:v=>v.toUpperCase()})}</label>${qualityBatchHtml(node)}`}
        ${isTelaKey(b.model)?'<span class="pk-note">本机 GPU 队列：1</span>':`<label>并发${selectHtml('data-pk-batch="concurrency"',['1','2','3','4','5'],String(node.concurrency||3))}</label>`}
        <button type="button" data-pk="follow-all" title="清除每条的单独设置">全部跟随批量</button>`;
    const actions=`${linkBar(node)}${fitToggle(node)}
        ${reloadButton(node)}
        ${packLinked(node)?`<button type="button" data-pk="save-prompts" ${dirty?'':'disabled'}>保存提示词到 HTML${dirty?`（${dirty}）`:''}</button>`:''}
        ${pickButtons(node)}
        <button type="button" class="pk-primary pk-run" data-pk="${running?'stop':'run-all'}"><i data-lucide="${running?'square':'play'}" aria-hidden="true"></i><span>${running?(runs.get(node.id)?.stop?'正在收尾…':'停止排队'):runLabel(node,'一键运行')}</span></button>`;
    return `<div class="pk" data-pack="${esc(node.id)}">${bar(node,{summary:`资产节点 · 已定稿 ${done} / ${all.length}${node.allDone&&packLinked(node)?' · 已全部写入「'+DIRS.assets+'」':''}`,params,actions})}
      <div class="pk-list">${rowsHtml(node,r=>assetRowHtml(node,r))||'<div class="pk-note">还没有资产，点下面按钮添加。</div>'}</div>
      <div class="pk-foot"><button type="button" data-pk="add-row">＋ 新增资产（写提示词生成）</button><button type="button" data-pk="add-image">＋ 上传参考图</button></div></div>`;
}
function assetDep(node,id){
    const dep=rowById(node,id);
    if(!dep)return {error:`引用的资产 ${id} 不在这个节点里`};
    const c=childOf(dep);
    if(dep.kind==='locked'){const img=c?.images?.[0];return img?.url?{img,dep}:{error:`参考图 ${id} 没有图片`};}
    const img=chosenMedia(dep);
    return img?.url?{img,dep}:{wait:true,error:`依赖的 ${id} 还没有定稿图`};
}
async function assetExecute(node,row){
    const child=childOf(row);
    if(!child)throw new Error('这条资产的生成框已丢失');
    if(!String(row.prompt||'').trim())throw new Error('提示词是空的');
    const refs=(row.referenceIds||[]).map(id=>{const d=assetDep(node,id);if(d.error)throw new Error(d.error);return {...d.img,name:id,nodeId:d.dep.childId,imageIndex:0};});
    child.runSettings=settingsForStorage(assetRunSettings(node,row));
    child.promptDraftText=row.prompt;
    child.promptDraftHtml=promptHtmlWithMentionTokens(row.prompt,refs)||escapeHtml(row.prompt);
    child.promptDraftTouched=true;child.runPromptRefs=refs;
    row.error='';row.pinned=false;row.queued=false;
    await runCascadeStepIntoNode(child,child,refs,null);
    const latest=latestOf(child);
    if(!latest)throw new Error('任务没有返回图片');
    row.chosenUrl=latest.url;
}

/* ================= 分镜节点 ================= */
// 视频接续（Easy H3 v7「接续合并」）：接续 = 本镜头接着上一镜头的结尾生成；硬切 = 独立生成。
const CONTEXT_FRAMES=['自动','0+5','5+0','5+5','22+0','22+5','22+22','39+0','39+5','39+22','39+39'];
const BATCH_CONTINUATION=[
    {key:'auto',label:'自动（按制作包）'},
    {key:'cut',label:'硬切（全部分镜）'},
    {key:'continue',label:'接续（全部分镜）'},
];
function normTransition(v){
    const t=String(v??'').trim().toLowerCase();
    if(['接续','续接','连续','无缝','continue','continuation','continuous','seamless'].includes(t))return 'continue';
    if(['硬切','切','切镜','剪切','cut','hard_cut','hardcut','hard cut'].includes(t))return 'cut';
    return '';
}
function normFrames(v){
    if(v===null||v===undefined||v==='')return '';
    if(Array.isArray(v)&&v.length===2)v=`${v[0]}+${v[1]}`;
    else if(typeof v==='object')v=`${v.first??v['1st']??''}+${v.second??v['2nd']??''}`;
    let t=String(v).replace(/\s/g,'').replace('＋','+');
    if(['0','5','22','39'].includes(t))t=`${t}+${t}`;
    return t==='0+0'||CONTEXT_FRAMES.includes(t)?t:'';
}
function shotIndex(node,row){return workRows(node).indexOf(row);}
function shotTransition(node,row){
    if(shotIndex(node,row)<=0)return 'cut';
    const o=row.override?.transition,b=node.batch?.continuation||'auto';
    // 手动批量选择优先于每镜单独设置；自动时才读取制作包字段，再回退到接续。
    const t=b!=='auto'?b:(o||row.transition||'continue');
    return t==='continue'&&shotFrames(node,row)!=='0+0'?'continue':'cut';
}
function shotFrames(node,row){
    const b=node.batch?.contextFrames||'自动';
    return b!=='自动'?b:(row.contextFrames||'自动');
}
function previousShot(node,row){const list=workRows(node);const i=list.indexOf(row);return i>0?list[i-1]:null;}
function shotEffective(node,row){
    const o=row?.override||{},b=node.batch||{};
    return {engine:o.engine||b.engine||'',ratio:o.ratio||b.ratio||'16:9',apiRes:o.apiRes??b.apiRes??'',h3Res:o.h3Res||b.h3Res||'480P',telaSide:o.telaSide??b.telaSide??640,telaLora:o.telaLora??b.telaLora??'',telaLoraStrength:o.telaLoraStrength??b.telaLoraStrength??1,telaSteps:o.telaSteps??b.telaSteps??5,telaLupEnabled:o.telaLupEnabled??b.telaLupEnabled??false,telaLupModel:o.telaLupModel??b.telaLupModel??(telaLatentUpscalerOptions().find(x=>x.key)?.key||''),telaLupScale:o.telaLupScale??b.telaLupScale??1.5,telaWindowEnabled:o.telaWindowEnabled??b.telaWindowEnabled??true,telaWindowFrames:o.telaWindowFrames??b.telaWindowFrames??141,telaWindowOverlap:o.telaWindowOverlap??b.telaWindowOverlap??39};
}
function shotRefs(node,row){
    const assets=assetImages(node);
    const out=[],voiceRefs=[],voiceIds=new Set(),problems=[];
    for(const ref of row.refs||[]){
        if(ref.type==='asset'){
            const a=assets.get(ref.id);
            if(!a){problems.push(`没有连接包含 ${ref.id} 的资产节点`);continue;}
            if(a.missing){problems.push(`资产 ${ref.id} 还没有定稿图`);continue;}
            out.push({...a.img,name:ref.id,assetId:ref.id,kind:'image',nodeId:a.row.childId});
            if(a.voiceAudio?.url&&!voiceIds.has(ref.id)){voiceIds.add(ref.id);voiceRefs.push({...a.voiceAudio,name:a.voiceAudio.name||`${a.row.name||ref.id} 角色音色`,kind:'audio',voiceAssetId:ref.id,voiceAssetName:a.row.name||ref.id});}
        }else if(ref.url)out.push({url:ref.url,name:ref.name||'',kind:ref.kind||mediaKindForItem(ref)});
    }
    // 角色音频统一排在手动参考素材之后，保证 <Audio N> 编号稳定。
    out.push(...voiceRefs);
    return {refs:out,problems};
}
function refChip(node,ref,i,assets){
    const icon=ref.type==='asset'?'':ref.kind==='audio'?'♪ ':ref.kind==='video'?'🎬 ':'🖼 ';
    const label=ref.type==='asset'?ref.id:(ref.name||ref.kind);
    const cls=ref.type==='asset'?'pk-ref':'pk-ref file';
    // 悬浮预览用：资产引用取资产节点里的定稿图，上传的文件用它自己的地址。
    const a=ref.type==='asset'?(assets||assetImages(node)).get(ref.id):null;
    const m=ref.type==='asset'?a?.img:ref;
    const kind=m?.url?mediaKindForItem(m):'';
    const name=ref.type==='asset'?`${ref.id}${a?.row?.name?' · '+a.row.name:''}`:(ref.name||'');
    const pv=m?.url?` data-pv="${esc(m.url)}" data-pv-thumb="${esc(kind==='image'?(thumbUrl(m,480)||m.url):'')}" data-pv-kind="${esc(kind)}"`:` data-pv="" data-pv-kind="missing"`;
    return `<span class="${cls}"${pv} data-pv-name="${esc(name)}">${icon}${esc(label)}<button type="button" data-pk="del-ref" data-i="${i}" title="移除">×</button></span>`;
}
/* 鼠标移到参考标签上：在鼠标旁边悬浮一个预览框显示引用的图（视频静音循环播放），预览框跟着鼠标小范围移动；
   移到另一个标签就换成那一张；离开这一排参考标签就关闭。 */
(()=>{
    let box=null,curChip=null,line=null,raf=0,mx=0,my=0;
    const ensure=()=>{if(box&&box.isConnected)return box;box=document.createElement('div');box.className='pk-ref-pop';document.body.appendChild(box);return box;};
    const place=()=>{if(!box)return;const w=box.offsetWidth||280,h=box.offsetHeight||200,vw=innerWidth,vh=innerHeight;
        let x=mx+18,y=my+18;if(x+w>vw-8)x=mx-w-18;if(y+h>vh-8)y=my-h-18;box.style.transform=`translate(${Math.max(8,x)}px,${Math.max(8,y)}px)`;};
    const show=chip=>{
        const b=ensure(),url=chip.dataset.pv,kind=chip.dataset.pvKind,name=chip.dataset.pvName||'';
        const media=!url?`<div class="pk-ref-pop-empty">${esc(name.split(' · ')[0])} 还没有定稿图</div>`
            :kind==='video'?`<video src="${esc(url)}" muted autoplay loop playsinline></video>`
            :kind==='audio'?`<div class="pk-ref-pop-empty">♪ 音频参考</div>`
            :`<img src="${esc(chip.dataset.pvThumb||url)}" alt="">`;
        b.innerHTML=`${media}<div class="pk-ref-pop-name">${esc(name)}</div>`;
        b.style.display='block';
        b.querySelector('img')?.addEventListener('load',place,{once:true});
    };
    const hide=()=>{if(box){box.style.display='none';box.innerHTML='';}curChip=null;line=null;};
    document.addEventListener('mousemove',e=>{
        mx=e.clientX;my=e.clientY;
        const chip=e.target.closest?.('.pk-ref[data-pv]');
        if(chip){
            if(chip.closest('[data-pk="del-ref"]'))return;
            if(chip!==curChip){curChip=chip;line=chip.closest('.pk-refline');show(chip);}
        }else if(curChip){
            // 在同一排参考标签的空隙里时保持当前这张；离开这一排就关闭
            const inLine=line&&line.isConnected&&e.target.closest?.('.pk-refline')===line;
            if(!inLine){hide();return;}
        }else return;
        place();
    },{passive:true});
    document.addEventListener('mouseleave',hide);
    window.addEventListener('blur',hide);
    document.addEventListener('wheel',()=>{if(curChip&&!curChip.isConnected)hide();},{passive:true});
})();
// 3.8.0：分镜卡片上的预估价格。和「生成视频」实际提交的参数一致：模型、时长、比例、分辨率、参考图 / 视频 / 音频（含故事板宫格图）。
let shotPriceHooked=false;
function shotPriceHtml(node,row){
    const eff=shotEffective(node,row);
    if(!eff.engine)return '';
    if(isH3Engine(eff.engine)||isTelaKey(eff.engine))return '<span class="pk-price is-free" title="本机 H3-tela 运行，不扣 API 站费用">本机 · 不扣费</span>';
    const P=window.CanvasPricing,ctxOf=window.CanvasPriceContext;
    const m=resolveModel('video',eff.engine);
    if(!P||!ctxOf||!m)return '';
    if(m.provider!=='feihou')return '';
    if(!shotPriceHooked){shotPriceHooked=true;window.addEventListener('feihou-pricing-updated',()=>{try{render();}catch(_){}});}
    const feed=P.feed();
    if(!feed){P.refresh();return '<span class="pk-price">读取价格…</span>';}
    let refs=[];
    try{refs=shotRefs(node,row).refs;const bm=shotBoardMedia(node,row);if(bm?.media)refs=[...refs,bm.media];}catch(_){}
    const seconds=Math.max(0.5,Math.min(30,Number(row.seconds)||5));
    const rs={engine:'api',apiKind:'video',videoProvider:m.provider,videoModel:m.name,videoDuration:Math.max(1,Math.min(60,Math.round(seconds))),
        videoAspect:eff.ratio,videoResolution:eff.apiRes||'',videoMultimodal:true,videoUseFrameRoles:false,videoGenerateAudio:true};
    let model=m.name;
    try{if(typeof previewRoutedModelForPrice==='function')model=previewRoutedModelForPrice(model,m.provider,refs,rs)||model;}catch(_){}
    let r=null;
    try{r=P.estimate(ctxOf(rs,refs,true,m.provider,model,1),feed);}catch(_){}
    if(!r?.text)return '';
    // 分辨率选「默认」时价格页会给各分辨率的区间：卡片只显示最低档「起」，悬停看各档；选了分辨率就是一个明确价格。
    const ranged=/^(约 )?¥([\d.]+)–[\d.]+$/.exec(r.text);
    const txt=ranged?`¥${ranged[2]} 起`:/^(约 )?¥/.test(r.text)?'预估 '+r.text.replace(/^约 /,''):r.text;
    const tip=(r.title||'')+(ranged?'\n分辨率是「默认」时按站点默认档计费；选好分辨率可看到准确价格。':'');
    return `<span class="pk-price" title="${esc(tip)}">${esc(txt)}</span>`;
}
function shotRowHtml(node,row,assets){
    const o=row.override||{};
    const dirty=row.fromPack&&packLinked(node)&&(row.prompt||'')!==(row.savedPrompt||'');
    const b=busy(row);
    const used=new Set((row.refs||[]).filter(r=>r.type==='asset').map(r=>r.id));
    const avail=[...assets.keys()].filter(id=>!used.has(id));
    const addAsset=avail.length?`<select data-pk-add-asset title="添加资产图作为参考"><option value="">＋ 资产</option>${avail.map(id=>`<option value="${esc(id)}">${esc(id)} ${esc(assets.get(id).row.name||'')}</option>`).join('')}</select>`:'';
    const eff=shotEffective(node,row);
    const isH3=isH3Engine(eff.engine);
    const opts=engineOptions(node);
    return `<div class="pk-row${row.skip?' is-skipped':''}" data-row="${esc(row.id)}">
      <div class="pk-left">
        <div class="pk-head">${pickBox(node,row)}<input class="pk-idin" data-pk-field="id" value="${esc(row.id)}" title="镜头编号" spellcheck="false"><input class="pk-name" data-pk-field="title" value="${esc(row.title||'')}" placeholder="镜头标题" spellcheck="false">
          <label class="pk-sec">时长<input type="number" min="0.5" max="30" step="0.1" data-pk-field="seconds" value="${esc(row.seconds||5)}">秒</label>
          <span class="pk-updown"><button type="button" data-pk="up" title="上移">↑</button><button type="button" data-pk="down" title="下移">↓</button></span>
          ${shotPriceHtml(node,row)}<button type="button" class="pk-x" data-pk="del-row" title="删除这个镜头">×</button></div>
        <div class="pk-refline"><span class="pk-lbl">参考（按顺序）</span>${(row.refs||[]).map((r,i)=>refChip(node,r,i,assets)).join('')||'<span class="pk-note">无参考素材（文生视频）</span>'}${boardChip(node,row)}${addAsset}<button type="button" class="pk-mini" data-pk="add-ref-file" title="上传参考图片 / 音频 / 视频">＋ 上传</button></div>
        ${row.speech&&row.speech!=='本段无口播'?`<div class="pk-use">口播：${esc(row.speech)}</div>`:''}
        <textarea class="pk-prompt" data-pk-field="prompt" spellcheck="false" placeholder="写这个镜头的中文视频提示词">${esc(row.prompt)}</textarea>
        <div class="pk-dirty" ${dirty?'':'hidden'}>已修改，还没保存到 HTML</div>
        ${row.packMissing?`<div class="pk-file err">制作包页面里已经没有 ${esc(row.id)} 这个镜头，因为正在生成没有删除；生成完再点一次「重新载入」就会删掉。</div>`:''}
      </div>
      <div class="pk-right"><button type="button" class="pk-skipbar${row.skip?' on':''}" data-pk="skip" ${b?'disabled':''} title="${row.skip?'点一下取消跳过':'跳过这个镜头：一键运行不生成，没有视频时合并也不使用'}">${row.skip?`已跳过 · 一键运行不生成${chosenMedia(row)?.url?'，合并仍用已有视频':'，合并也不使用'}`:'跳过这个镜头'}</button>${boxHtml(row,'is-video')}
        <div class="pk-set">
          ${selectHtml('data-pk-row="engine" title="本镜头的视频模型"',opts,o.engine||'',{follow:true})}
          ${isH3?selectHtml('data-pk-row="h3Res" title="分辨率"',H3_RES,o.h3Res||'',{follow:true}):selectHtml('data-pk-row="apiRes" title="分辨率"',API_RES,o.apiRes??'',{follow:true,label:v=>v||'默认'})}
          ${selectHtml('data-pk-row="ratio" title="比例"',H3_RATIOS,o.ratio||'',{follow:true})}
          ${isTelaKey(eff.engine)?telaVideoPackControls('row',eff,true):''}
          ${isH3&&shotIndex(node,row)>0?selectHtml(`data-pk-row="transition" title="和上一个镜头怎么衔接（现在：${shotTransition(node,row)==='continue'?'接续 '+shotFrames(node,row):'硬切'}）"`,[{key:'continue',label:'接续上一镜'},{key:'cut',label:'硬切'}],o.transition||'',{follow:true}):''}
        </div>
        <div class="pk-acts">${pkAction('run',row.queued&&!b?'排队中':mediaHistory(childOf(row)).length?'重新生成':'生成视频',row.queued&&!b?'clock-3':mediaHistory(childOf(row)).length?'refresh-cw':'video',b||row.queued?'disabled':'')}${pkAction('replace-video','上传视频','upload',b||row.queued?'disabled':'')}${row.queued&&!b?pkAction('cancel-queued','取消排队','x'):b&&childOf(row)&&smartCanCancelWaiting(childOf(row))?pkAction('cancel','取消','x'):''}</div>
        ${candsHtml(row)}${fileState(node,row,DIRS.shots)}
      </div></div>`;
}
function shotsBody(node){
    syncRows(node);
    const all=workRows(node).filter(r=>!r.skip||rowDone(node,r)),done=all.filter(r=>rowDone(node,r)).length,b=node.batch||{};
    const running=runs.has(node.id),dirty=dirtyRows(node).length;
    const assets=assetImages(node);
    const isH3=isH3Engine(b.engine||'');
    const hasBoard=upstream(node,'pack-board').length>0;
    const fmt=node.format||'any';
    const fmtCtl=node.formatLocked?`<span class="pk-folder">格式：${fmt==='h3'?'H3':'Seedance'}</span>`:`<label>提示词格式${selectHtml('data-pk-batch="format"',[{key:'any',label:'不限'},{key:'h3',label:'H3'},{key:'seedance',label:'Seedance'}],fmt)}</label>`;
    const params=`${fmtCtl}
        <label>视频模型${selectHtml('data-pk-batch="engine"',engineOptions(node),b.engine||'')}</label>
        ${isH3?`<label>分辨率${selectHtml('data-pk-batch="h3Res"',H3_RES,b.h3Res||'480P')}</label><button type="button" data-pk="h3-settings" title="${b.engine===H3V2?'H3 Turbo V2':'H3 Turbo'} 的模型路径、LoRA、步数、采样、音频、修脸与视频接续">H3 模型设置</button>`
               :isTelaKey(b.engine)?telaVideoPackControls('batch',b):`<label>分辨率${selectHtml('data-pk-batch="apiRes"',API_RES,b.apiRes??'',{label:v=>v||'默认'})}</label>`}
        <label>比例${selectHtml('data-pk-batch="ratio"',H3_RATIOS,b.ratio||'16:9')}</label>
        ${isH3?`<label>分镜衔接${selectHtml('data-pk-batch="continuation"',BATCH_CONTINUATION,b.continuation||'auto')}</label>`:isTelaKey(b.engine)?'<span class="pk-note">本机 GPU 队列：1</span>':`<label>并发${selectHtml('data-pk-batch="concurrency"',['1','2','3','4','5','6','7','8','9','10'],String(node.concurrency||1))}</label>`}
        ${hasBoard?`<label class="pk-check" title="勾选后，每个镜头会把故事板节点里同镜号的定稿宫格图加为最后一张参考图，并在提示词末尾说明它只用来引导构图"><input type="checkbox" data-pk-batch-bool="useBoard" ${b.useBoard?'checked':''}>用故事板引导构图</label>`:''}
        <button type="button" class="pk-batch-follow" data-pk="follow-all" title="清除每条分镜的单独设置，全部恢复跟随批量参数"><i data-lucide="list-checks" aria-hidden="true"></i><span>全部跟随批量</span></button>`;
    const actions=`${linkBar(node)}${fitToggle(node)}
        ${hasBoard?'':'<button type="button" data-pk="add-board" title="按这些镜头新建故事板节点（每镜一张宫格图，先核对构图再生成视频）">＋ 故事板节点</button>'}
        ${reloadButton(node)}
        ${packLinked(node)?`<button type="button" data-pk="save-prompts" ${dirty?'':'disabled'}>保存提示词到 HTML${dirty?`（${dirty}）`:''}</button>`:''}
        ${pickButtons(node)}
        <button type="button" class="pk-primary pk-run" data-pk="${running?'stop':'run-all'}"><i data-lucide="${running?'square':'play'}" aria-hidden="true"></i><span>${running?(runs.get(node.id)?.stop?'正在收尾…':'停止排队'):runLabel(node,'一键运行')}</span></button>`;
    const noAssets=!upstream(node,'pack-assets').length?'<div class="pk-hint">提示：把资产节点连到这个分镜节点，镜头就能直接使用定稿的资产图（P1、P2…）。</div>':'';
    return `<div class="pk" data-pack="${esc(node.id)}">${bar(node,{summary:`分镜节点 · 已定稿 ${done} / ${all.length}${node.allDone&&packLinked(node)?' · 已写入「'+DIRS.shots+'」':''}`,params,actions})}${noAssets}
      <div class="pk-list">${rowsHtml(node,r=>shotRowHtml(node,r,assets))||'<div class="pk-note">还没有镜头，点下面按钮添加。</div>'}</div>
      <div class="pk-foot"><button type="button" data-pk="add-row">＋ 新增镜头</button></div></div>`;
}
function ensureH3Template(node,engine){
    if((engine||node.batch?.engine)===H3V2){
        // V2 模板：只建一次，之后用户在「H3 模型设置」里改的都存在它上面。
        let v=node.h3v2TemplateId&&byId(node.h3v2TemplateId);
        if(v&&v.remixEasyH3V2)return v;
        const keep=selectedId;
        v=createRemixEasyH3V2Node(node.x,node.y,{skipUndo:true,select:false});
        v.packHidden=true;v.packOwner=node.id;v.title='分镜节点 · H3 Turbo V2 模型设置';selectedId=keep;
        node.h3v2TemplateId=v.id;
        return v;
    }
    let t=node.h3TemplateId&&byId(node.h3TemplateId);
    if(t&&t.remixEasyH3Turbo){
        if(node.h3?.turbo&&!node.h3.moved){t.steps=node.h3.steps||9;t.firstSteps=node.h3.firstSteps||4;t.secondSteps=t.steps-t.firstSteps;node.h3={...node.h3,moved:true};}
        return t;
    }
    // Older shot nodes used the single-pass Remix Easy H3 template: switch to the v7 two-pass Turbo graph.
    if(t){const i=nodes.indexOf(t);if(i>=0)nodes.splice(i,1);}
    if(!node.h3||!node.h3.turbo)node.h3={turbo:true,steps:9,firstSteps:4};
    const keep=selectedId;
    t=createRemixEasyH3Node(node.x,node.y,{skipUndo:true,select:false,turbo:true});
    t.packHidden=true;t.packOwner=node.id;t.title='分镜节点 · H3 模型设置';selectedId=keep;
    node.h3={...(node.h3||{}),turbo:true,moved:true};
    node.h3TemplateId=t.id;
    return t;
}
function makeH3Child(node,row,engine){
    const t=ensureH3Template(node,engine);
    // Cloned from the hidden template instead of createRemixEasyH3Node(), so it never flashes on the canvas.
    const c=JSON.parse(JSON.stringify(t));
    Object.assign(c,{id:uid('remix-h3'),packHidden:true,packOwner:node.id,title:row.id,x:node.x,y:node.y,materials:[],running:false,pendingTasks:[],created_at:Date.now(),
        segments:[{id:uid('seg'),start:0,duration:5,prompt:'',refs:{image:[],video:[],audio:[]},refItems:[],trimIn:0,trimOut:5,result:null,results:[]}],selectedSegmentId:''});
    ['remixProgress','remixProgressMessage','remixPreviewUrl','remixProgressJobId','remixPreviewFrames','runStartedAt','runFinishedAt','pending'].forEach(k=>delete c[k]);
    nodes.push(c);
    return c;
}
function makeImageChild(node,row,extra={}){
    const c={id:uid('smart'),type:'smart-image',packHidden:true,packOwner:node.id,title:row.id,x:node.x,y:node.y,images:[],scale:1,
        assetImport:{id:row.id,name:row.name||row.title||row.id,source:node.pack?.title||''},created_at:Date.now(),...extra};
    nodes.push(c);
    return c;
}
function shotChild(node,row,engine){
    let c=childOf(row);
    const wantH3=isH3Engine(engine);
    // old single-pass H3 children are replaced by v7 Turbo ones; Turbo 与 V2 的子节点按引擎各用各的
    if(c&&isH3Child(c)===wantH3&&(!wantH3||(c.remixEasyH3Turbo&&Boolean(c.remixEasyH3V2)===(engine===H3V2))))return c;
    // Switching engines keeps the old results reachable through the row's own list.
    if(c)row.oldChildIds=[...(row.oldChildIds||[]),c.id];
    const uploaded=c?.uploadedMedia;
    c=wantH3?makeH3Child(node,row,engine):makeImageChild(node,row);
    if(uploaded?.length)c.uploadedMedia=uploaded;   // 换视频模型时，上传过的视频跟着到新的生成框
    row.childId=c.id;
    return c;
}
/* 仅把资产节点绑定的角色音频模式写入 H3 六段提示词；不读取或修改故事板。 */
function applyAssetVoicePrompt(prompt,visual,audio){
 const images=visual.filter(r=>mediaKindForItem(r)==='image'),bindings=[],seen=new Set();
 const usedSpeakerIds=new Set([...String(prompt).matchAll(/\(S(\d+)\)/g)].map(m=>Number(m[1])));
 let nextSpeaker=1;
 for(const ref of audio){
  const id=String(ref.voiceAssetId||'');if(!id||seen.has(id))continue;seen.add(id);
  const imageIndex=images.findIndex(x=>String(x.assetId||x.name||'')===id)+1;if(!imageIndex)continue;
  const audioIndex=audio.indexOf(ref)+1;
  const subjectMatch=String(prompt).match(new RegExp('<Subject\\s*(\\d+)>[^\\n]*<Picture '+imageIndex+'>','i'));
  const speaker=subjectMatch?'<Subject '+subjectMatch[1]+'>':'the character shown in <Picture '+imageIndex+'>';
  let speakerId='';
  if(ref.voiceMode!=='fully_copy'){
   const sidMatch=subjectMatch?String(prompt).match(new RegExp('<Subject\\s*'+subjectMatch[1]+'\\s*>\\s*\\(S(\\d+)\\)','i')):null;
   if(sidMatch)speakerId='S'+sidMatch[1];
   else{while(usedSpeakerIds.has(nextSpeaker))nextSpeaker++;speakerId='S'+nextSpeaker;usedSpeakerIds.add(nextSpeaker++);}
  }
  bindings.push({imageIndex,audioIndex,speaker,speakerId,voiceMode:ref.voiceMode==='fully_copy'?'fully_copy':'reference'});
 }
 if(!bindings.length)return prompt;
 let out=String(prompt||'');
 out=out.split('\n').filter(line=>!/^Asset-bound audio instruction:/i.test(line)&&!/^Voice identity binding \(asset audio\):/i.test(line)&&!/^<Audio\s*\d+>.*(?:voice-timbre reference|original recording bound|asset-bound voice|fully_copy - reuse the complete source|fully_copy - reuse this complete source|reference - use as the voice-timbre)/i.test(line)).join('\n');
 const shotIds=[...new Set([...out.matchAll(/\[Shot\s*(\d+)\]/gi)].map(m=>Number(m[1])))].sort((a,b)=>a-b);
 const shotScope=shotIds.length?shotIds.map(n=>'[Shot '+n+']').join(', '):'[Shot 1]';
 const subjectLines=bindings.map(b=>b.voiceMode==='fully_copy'
  ? '<Audio '+b.audioIndex+'> is the original recording bound to '+b.speaker+'; its complete audio signal and spoken content are reused as the target video\'s soundtrack.'
  : '<Audio '+b.audioIndex+'> is the voice-timbre reference for '+b.speaker+' ('+b.speakerId+'); generate new dialogue without copying the source recording.');
 const retentionLines=bindings.map(b=>b.voiceMode==='fully_copy'
  ? '<Audio '+b.audioIndex+'> (throughout '+shotScope+'): fully_copy - reuse this complete source recording 1:1 as the target video\'s final audio track.'
  : '<Audio '+b.audioIndex+'> (throughout '+shotScope+'): reference - use only as the voice-timbre reference for '+b.speaker+' ('+b.speakerId+'); do not copy the original signal or dialogue.');
 const insertBefore=(text,section,lines)=>{
  const re=new RegExp('(\\n\\s*'+section+'\\s*[:：])','i');
  return re.test(text)?text.replace(re,'\n'+lines.join('\n')+'\n$1'):text+'\n'+lines.join('\n');
 };
 out=insertBefore(out,'summary',subjectLines);
 out=insertBefore(out,'detailed_description',retentionLines);
 const requiredTaskTypes=[];
 if(bindings.some(b=>b.voiceMode==='fully_copy'))requiredTaskTypes.push('audio reuse');
 if(bindings.some(b=>b.voiceMode==='reference'))requiredTaskTypes.push('audio reference');
 if(requiredTaskTypes.length){
  const summaryRe=/(summary\s*[:：]\s*\n?)(\s*)\[([^\]]*)\]/i;
  if(summaryRe.test(out)){
   out=out.replace(summaryRe,(m,head,space,tags)=>{
    const parts=tags.split(/\s*\+\s*/).map(x=>x.trim()).filter(Boolean);
    for(const type of requiredTaskTypes)if(!parts.includes(type))parts.push(type);
    return head+space+'['+parts.join(' + ')+']';
   });
  }
 }
 const detailAt=out.search(/\n\s*detailed_description\s*[:：]/i);
 if(detailAt>=0){
  const tail=out.slice(detailAt+1),nextSection=tail.search(/\n\s*(?:overall_soundscape|non_diegetic_music)\s*[:：]/i);
  const detailEnd=nextSection>=0?detailAt+1+nextSection:out.length;let detail=out.slice(detailAt,detailEnd);
  for(const b of bindings){
   if(b.voiceMode==='fully_copy')continue;
   const m=String(b.speaker).match(/<Subject\\s*(\\d+)>/i);if(!m)continue;
   detail=detail.replace(new RegExp('(<Subject\\s*'+m[1]+'>)(?!\\s*\\('+b.speakerId+'\\))','g'),'$1 ('+b.speakerId+')');
  }
  const shotInstructions=bindings.map(b=>b.voiceMode==='fully_copy'
   ? 'Asset-bound audio instruction: <Audio '+b.audioIndex+'> is the original soundtrack; visible mouth movements follow this exact recording; do not generate replacement dialogue.'
   : 'Asset-bound audio instruction: '+b.speaker+' ('+b.speakerId+') uses the voice timbre of <Audio '+b.audioIndex+'> for newly generated dialogue; do not reuse the source recording.');
  const instruction=shotInstructions.join(' ');
  if(/\[Shot\s*\d+\]/i.test(detail)){
   detail=detail.replace(/(\[Shot\s*\d+\][^\n]*)/gi,'$1\n'+instruction);
  }else detail+='\n'+instruction;
  out=out.slice(0,detailAt)+detail+out.slice(detailEnd);
 }
 return out.replace(/\n{3,}/g,'\n\n').trim();
}
async function shotExecute(node,row){
    const eff=shotEffective(node,row);
    if(!eff.engine)throw new Error('请先选择视频模型');
    let prompt=String(row.prompt||'').trim();
    if(!prompt)throw new Error('提示词是空的');
    const {refs,problems}=shotRefs(node,row);
    if(problems.length)throw new Error(problems[0]);
    const voiceRefsEnabled=isH3Engine(eff.engine)||isTelaKey(eff.engine);
    const generationRefs=voiceRefsEnabled?refs:refs.filter(r=>!r.voiceAssetId);
    // 用故事板引导构图：本镜的宫格图追加为最后一张参考图，提示词末尾按 H3 / 自然语言格式说明它的用途。
    const bm=shotBoardMedia(node,row);
    if(bm.problem)throw new Error(bm.problem);
    if(bm.media){
        const imgCount=refs.filter(r=>mediaKindForItem(r)==='image').length;
        if(imgCount>=9)throw new Error(`本镜已有 ${imgCount} 张参考图，放不下故事板宫格图（最多 9 张）；去掉一张参考图，或取消「用故事板引导构图」`);
        refs.push(bm.media);
        prompt+=boardPromptSuffix(isH3Engine(eff.engine),imgCount+1,bm.media.boardGrid);
    }
    const seconds=Math.max(0.5,Math.min(30,Number(row.seconds)||5));
    const visual=generationRefs.filter(r=>['image','video'].includes(mediaKindForItem(r)));
    const audio=generationRefs.filter(r=>mediaKindForItem(r)==='audio');
    if(voiceRefsEnabled&&audio.length>3)throw new Error(`本镜头有 ${audio.length} 段参考音频，H3 最多支持 3 段；请减少本镜头绑定的角色音色或手动音频参考`);
    const fullyCopyCount=audio.filter(r=>r.voiceAssetId&&r.voiceMode==='fully_copy').length;
    if(fullyCopyCount>1)throw new Error('同一镜头只能有一段「固定音频（完整复用原录音）」；H3 的 fully_copy 会占用成片完整音轨，不能同时固定多段完整音轨');
    if(fullyCopyCount===1&&audio.length>1)throw new Error('本镜头已选择「固定音频（完整复用原录音）」，它会作为成片完整音轨；请移除本镜头其他音频参考，避免音轨用途冲突');
    if(voiceRefsEnabled)prompt=applyAssetVoicePrompt(prompt,visual,audio);
    row.error='';row.pinned=false;row.queued=false;
    if(isH3Engine(eff.engine)){
        if(audio.length&&!visual.length)throw new Error('参考音频需要至少一张参考图或视频；或去掉音频走文生视频');
        if(visual.filter(r=>mediaKindForItem(r)==='image').length>9)throw new Error('Easy H3 每个镜头最多 9 张参考图');
        const c=shotChild(node,row,eff.engine);
        const t=ensureH3Template(node,eff.engine);
        const total=Math.max(2,Math.min(200,Number(t.steps)||(t.remixEasyH3V2?10:9)));
        const first=Math.max(1,Math.min(total-1,Number(t.firstSteps)||4));
        const cont=shotTransition(node,row)==='continue';
        let continueRef=null;
        if(cont){
            const prev=previousShot(node,row),m=prev&&chosenMedia(prev);
            if(!m?.url)throw new Error(`本镜头设为接续上一镜，但上一镜（${prev?.id||'?'}）还没有定稿视频；先生成上一镜，或把衔接改成硬切`);
            continueRef={...m,kind:'video',origin:`上一镜 ${prev.id}`};
        }
        Object.assign(c,{resolution:eff.h3Res,aspectRatio:eff.ratio,steps:total,firstSteps:first,secondSteps:total-first,seconds,duration:seconds,autoDurationAlign:false,
            audioGenerate:t.audioGenerate!==false,faceRefine:t.faceRefine!==false,faceMode:t.faceMode,faceMaxFaces:t.faceMaxFaces,fps:t.fps||24,batch:1,seedMode:t.seedMode,seed:t.seed,
            continueMode:cont?'continue':'cut',contextFrames:shotFrames(node,row),continueRef,
            workflow:t.workflow,h3SaveOutputs:{...(t.h3SaveOutputs||{})},h3Settings:JSON.parse(JSON.stringify(remixEasyH3Settings(t)))});
        const seg=smartMinimaxSelectedSegment(c);
        seg.prompt=prompt;seg.duration=seconds;seg.trimIn=0;seg.trimOut=seconds;
        seg.refItems=[...visual.filter(r=>mediaKindForItem(r)==='image'),...visual.filter(r=>mediaKindForItem(r)==='video'),...audio].map(r=>({...r,kind:mediaKindForItem(r)}));
        const before=seg.result?.url||'';
        const keep={selectedId,selectedIds:[...selectedIds]};
        await runMinimaxNode(c.id);
        selectedId=keep.selectedId;selectedIds=keep.selectedIds;
        const after=smartMinimaxSelectedSegment(c)?.result?.url||'';
        // 直接带出真实原因（runMinimaxNode 失败时记在 c.runError 上）。
        if(!after||after===before)throw new Error(c.runError?.message?`Easy H3 没有返回视频：${c.runError.message}`:'Easy H3 没有返回视频（原因见生成日志）');
        row.chosenUrl=after;
        return;
    }
    const isTela=isTelaKey(eff.engine);
    const m=isTela?null:resolveModel('video',eff.engine);
    if(!isTela&&!m)throw new Error('这个视频模型已不可用，请重新选择');
    if(visual.filter(r=>mediaKindForItem(r)==='image').length>9)throw new Error('每个镜头最多 9 张参考图');
    const c=shotChild(node,row,'api');
    if(isTela)c.telaCanvasPreview=true;else delete c.telaCanvasPreview;
    const telaRefMode=isTela && /(ref2va_pruned_int8|ref2va)/i.test(telaPath(eff.engine));
    const rs=isTela?{...ordinaryMediaSettings(settings,'video'),engine:'tela',apiKind:'video',provider_id:'tela',model:telaPath(eff.engine),telaVideoCheckpoint:telaPath(eff.engine),telaVideoSide:Number(eff.telaSide)||640,telaVideoLora:eff.telaLora||'',telaLoraStrength:Number(eff.telaLoraStrength??1),telaVideoSteps:Number(eff.telaSteps)||5,telaLupEnabled:!!eff.telaLupEnabled,telaLupModel:eff.telaLupModel||'',telaLupScale:Number(eff.telaLupScale)||1.5,telaWindowEnabled:eff.telaWindowEnabled!==false,telaWindowFrames:Number(eff.telaWindowFrames)||141,telaWindowOverlap:Number(eff.telaWindowOverlap)||39,videoDuration:Math.max(1,Math.min(30,seconds)),videoAspect:eff.ratio,videoMultimodal:telaRefMode,videoUseFrameRoles:!telaRefMode,videoGenerateAudio:true}:{...ordinaryMediaSettings(settings,'video'),engine:'api',apiKind:'video',videoProvider:m.provider,videoModel:m.name,
        videoDuration:Math.max(1,Math.min(60,Math.round(seconds))),videoAspect:eff.ratio,videoResolution:eff.apiRes||'',videoMultimodal:true,videoUseFrameRoles:false,videoGenerateAudio:true};
    c.runSettings=settingsForStorage(rs);c.promptDraftText=prompt;c.promptDraftHtml=escapeHtml(prompt);
    c.pending=1;c.running=true;c.runStartedAt=nowMs();delete c.runFinishedAt;c.runTimerHidden=false;
    render();
    try{
        const result=await generateUrlsForCurrentSettings(c,prompt,generationRefs,rs);
        if(!result.urls?.length)throw new Error('视频模型没有返回视频');
        const adds=result.urls.map((item,i)=>{const url=typeof item==='string'?item:item?.url||'';return {...(typeof item==='object'?item:{}),url,name:`${row.id}-${i+1}.mp4`,kind:'video',generatedResult:true};}).filter(x=>x.url);
        replaceOutputsToNodeWithHistory(c,adds,'video',null,{skipShift:true});
        row.chosenUrl=adds[0].url;
    }catch(e){
        if(typeof handleJimengPendingSignal==='function'&&handleJimengPendingSignal(c,e)){throw new Error('任务已转入平台排队，完成后会自动回填');}
        c.pending=0;c.running=false;throw e;
    }finally{render();}
}

/* ================= 故事板节点（宫格故事板） =================
 * 每个分镜一行：按分镜提示词里的 [Shot k] 子镜拆出关键瞬间，拼成 N 宫格故事板，在花算力生成视频之前先核对机位、构图和动作。
 * 宫格图提示词（版式 + 画风 + 一致性 + 逐格内容）由节点现场拼出、不显示给用户；用户选择宫格数、默认画风，也可以给每一镜单独选择「单色线稿 / 彩色」。
 * 数据契约见制作包交接文档「宫格故事板」：页面只提供每镜的 board_grid_count（1/2/4/6/8/9/12/16）。 */
// 只有这 5 种版式：4 宫格 2×2、6 宫格 2×3、8 宫格 2×4 / 4×2、9 宫格 3×3（写法均为「行×列」）。
const BOARD_LAYOUTS=[{key:'2x2',rows:2,cols:2},{key:'2x3',rows:2,cols:3},{key:'2x4',rows:2,cols:4},{key:'4x2',rows:4,cols:2},{key:'3x3',rows:3,cols:3}];
const BOARD_STYLES=[{key:'mono',label:'单色线稿'},{key:'color',label:'彩色'}];
const SHOT_BOARD_STYLES=[{key:'color',label:'彩色'},{key:'mono',label:'单色线稿'}];
const BOARD_STYLE_NAME={mono:'单色线稿',color:'彩色'};
const BOARD_PROMPT_LIMIT=4600;   // 生图接口单条提示词上限 5000 字，留余量
// 制作包给的 board_grid_count（技能里可能是 1/2/4/6/8/9/12/16）或已存的版式，统一归到上面 5 种：
// ≤4→2×2，5~6→2×3，7~8→2×4（竖画幅格子用 4×2），≥9→3×3；不是数字时返回空。
function layoutKey(v,cellRatio){
    if(typeof v==='string'&&BOARD_LAYOUTS.some(l=>l.key===v))return v;
    if(typeof v==='boolean'||v===null||v===undefined||v==='')return '';
    const n=Number(v);if(!Number.isFinite(n)||n<=0)return '';
    if(n<=4)return '2x2';if(n<=6)return '2x3';if(n<=8)return ratioNum(cellRatio)<1?'4x2':'2x4';return '3x3';
}
function boardLayoutOf(key,cellRatio){
    const l=BOARD_LAYOUTS.find(x=>x.key===layoutKey(key,cellRatio))||BOARD_LAYOUTS[0];
    return {...l,n:l.rows*l.cols,sheet:nearestRatio(ratioNum(cellRatio)*l.cols/l.rows)};
}
function layoutLabel(key){const l=BOARD_LAYOUTS.find(x=>x.key===key);return l?`${l.rows*l.cols} 宫格 · ${l.rows}×${l.cols}`:'';}
function ratioNum(r){const m=String(r||'').match(/^\s*(\d+(?:\.\d+)?)\s*[:：xX×]\s*(\d+(?:\.\d+)?)\s*$/);return m&&Number(m[2])?Number(m[1])/Number(m[2]):16/9;}
function nearestRatio(v){
    const list=[...new Set(Object.values(API_RATIO_VALUES).filter(Boolean))];
    let best=list[0]||'1:1',d=Infinity;
    for(const r of list){const x=Math.abs(Math.log(ratioNum(r)/v));if(x<d){d=x;best=r;}}
    return best;
}
// 去掉 H3 / Seedance 提示词里的结构标记，只留能直接读的画面描述（交接文档 split_subshots）。
function cleanBeat(t){
    return String(t||'')
        .replace(/^\s*\[Shot\s*\d+\]\s*/i,'')
        .replace(/\bAt\s+\d{1,2}:\d{2}(?:\.\d{1,3})?\s*[,，]?\s*/gi,'')
        // 保留 @图片N / @视频N 等引用标记，它们承载主体身份映射。
        .replace(/[→⇒]\s*(?:硬切|接续|切到|转场)[^\n]*$/,'')
        .replace(/\s+/g,' ').trim();
}
function splitSubshots(text){
    text=String(text||'');
    if(!text.trim())return [];
    const m=text.match(/detailed_description\s*[:：]([\s\S]*?)(?=\n\s*[a-z_]+\s*[:：]|$)/i);
    const body=m?m[1]:text;
    const blocks=body.split(/(?=\[Shot\s*\d+\])/i).map(b=>b.trim()).filter(b=>/^\[Shot\s*\d+\]/i.test(b));
    return blocks.map(cleanBeat).filter(Boolean);
}
function splitStoryboardMoments(text,action,context={}){
    // 动作字段负责时间顺序；自然语言正文负责参考主体与视觉细节。H3 六段式 prompt_zh 不参与。
    const nl=String(text||'').trim();
    let body=String(action||'').trim()||nl;
    if(!body)return [];
    // 纯镜头运动、灯光说明、声音说明不作为动作格；结束构图从 camera 字段单独提取。
    body=body.replace(/^竖幅?\s*\d+[:：]\d+\s*[^。！？]*[。！？]?\s*/,'');
    body=body.replace(/(?:声音|音效|声场|音乐|配乐)(?:是|为|包括|：|:)[^。！？；;]*[。！？；;]?/g,' ');
    body=body.replace(/(?:光源|照明|灯光)(?:是|为|从|由|位于)[^。！？；;]*[。！？；;]?/g,' ');
    body=body.replace(/(?:镜头|摄影机)(?:做|向|从|以|在|跟随)[^，,。！？；;]*[，,]?/g,' ');
    const camera=String(context.camera||'');
    let ending='';
    const endMatch=camera.match(/(?:结束时|结束在|结束于|最终停在|最终画面为|最后停在)[^。！？；;]*/);
    if(endMatch)ending=endMatch[0].replace(/^(?:结束时|结束在|结束于|最终停在|最终画面为|最后停在)/,'').trim();
    if(!ending){
        const m=nl.match(/(?:结束时|结束在|结束于|最终停在|最后停在)[^。！？；;]*/);
        if(m)ending=m[0].replace(/^(?:结束时|结束在|结束于|最终停在|最后停在)/,'').trim();
    }
    const clauses=body.split(/[，,；;。！？\n]+/).map(x=>x.trim()).filter(Boolean);
    const out=[];
    let subject='';
    const updateSubject=part=>{
        const m=part.match(/(?:@图片\d+\s*里的\s*)?([^，,。；;：:]+?)(?=(?:从|正|正在|向|把|将|沿|的右|的左|右前臂|左前臂|手臂|身体|站|走|跨|抽|挥|不格挡|用|同时|随后|接着|然后)|$)/);
        const known=part.match(/阿蘅|义体杀手甲|杀手甲|甲|乙/);
        if(known)subject=known[0];
        else if(m&&/阿蘅|杀手/.test(m[1]))subject=m[1].trim();
    };
    for(let part of clauses){
        part=part.replace(/^[，,。；;：:]+|[，,。；;：:]+$/g,'').trim();
        if(part.length<3)continue;
        if(/声音|音效|声场|回声|声响|升调|摩擦声|出鞘的声音|撞击声|压过/.test(part))continue;
        if(/^(?:竖幅|真人写实电影画面|画幅|光源|灯光|照明|镜头运动|镜头做|侧机位|正面机位|俯拍|仰拍|低机位|高机位|背景是|场景是|画面为|机位为)/.test(part))continue;
        if(/^(?:镜头|摄影机)/.test(part))continue;
        // 楼层数字是明确的连续运动信息，按出现顺序拆成前后两段，而不是一格塞进一串数字。
        const floors=part.match(/^(.*?(?:楼层数字|数字)[^：:]*)(?:[:：]\s*)(\d+(?:[、,，]\s*\d+){3,})$/);
        if(floors){
            const nums=floors[2].split(/[、,，]/).map(x=>x.trim()).filter(Boolean);
            const mid=Math.ceil(nums.length/2);
            out.push(floors[1]+'：'+nums.slice(0,mid).join('、')+'先后掠过');
            out.push('随后楼层数字 '+nums.slice(mid).join('、')+'继续从画面旁掠过');
            continue;
        }
        // 省略主语按最近一个明确人物补齐，保证每格都是完整可读的画面句。
        if(subject&&/^(?:他的|她的|其|用|把|顺着|同时|随后|接着|然后|再|并|让|使|整个人|身体|消失)/.test(part)){
            if(/^他的/.test(part)||/^她的/.test(part)||/^其/.test(part))part=subject+part.slice(2);
            else if(/^整个人/.test(part)||/^身体/.test(part)||/^消失/.test(part))part=subject+part;
            else part=subject+part;
        }
        updateSubject(part);
        // NL 正文若明确写了“逐节展开”，即使 action 摘要省略“逐节”，仍按原始动作的渐进过程拆两格。
        if(/逐节展开/.test(nl)&&/展开(?:成|为)/.test(part)&&!/(?:逐节|逐段|依次|分段)展开/.test(part))part=part.replace(/展开(?=成|为)/,'逐节展开');
        // “逐节/逐段展开”包含一个明确的中间展开态与完全展开态，可拆成两个连续关键帧。
        const unfold=part.match(/^(.*?)(沿[^，,]+)?(逐节|逐段|依次|分段)展开(?:成|为)(.+)$/);
        if(unfold){
            const who=unfold[1].trim(),along=String(unfold[2]||'').trim(),result=unfold[4].trim();
            out.push((who?who:'')+(along?along:'')+'开始逐节展开，复合刃处于展开过程中的中间状态');
            out.push((who?who:'')+(along?along:'')+'完全展开成'+result);
            continue;
        }
        // 连续动作中的“用……”是上一动作的具体执行方式，合并成一个完整瞬间。
        if(out.length&&/^用/.test(part)){out[out.length-1]+='，'+part;continue;}
        if(out.length&&/^(?:拦住去路|挡住去路|拦住)/.test(part)&&/(?:走出来|走出|出现)/.test(out[out.length-1])){out[out.length-1]+='，'+part;continue;}
        out.push(part);
    }
    // 同一主体连续的姿态补充并入前一格，避免把“站着”与“手掌摊开”拆成两个近似画面。
    for(let i=0;i<out.length-1;i++){
        if(/(?:站在|站立|停在)/.test(out[i])&&/^(?:手掌|右手|左手|双手|手臂|身体)/.test(out[i+1])){
            out.splice(i,2,out[i]+'，'+out[i+1]);i--;
        }
        if(/^先(?:吸气|呼气|深呼吸)/.test(out[i])&&/(?:血管|扩张|起伏)/.test(out[i+1])){
            out.splice(i,2,out[i]+'，'+out[i+1]);i--;
        }
    }
    // 从自然语言正文中提取 @图片N 与主体名称的对应关系，把引用补到 action 生成的格子里。
    const refMap=[];
    const refRe=/@图片(\d+)\s*(?:里的|里)?\s*(?:那把|那口)?\s*([^，,。；;：:]+?)(?=(?:从|正|正在|把|将|沿|侧身|站在|站|不格挡|用|右手|左手|挥|抬|跨|抽|外侧|横看|的刀背|的肩颈|$))/g;
    let rm;while((rm=refRe.exec(nl))!==null){const alias=rm[2].replace(/^(?:那把|那口|那个|那名)/,'').trim();if(alias.length>=2)refMap.push({id:rm[1],alias});}
    for(let i=0;i<out.length;i++){
        const beat=out[i],ids=[];
        for(const x of refMap){
            const short=x.alias.replace(/^义体/,'').replace(/^铁锈/,'');
            if(beat.includes(x.alias)||beat.includes(short))ids.push(x.id);
            else if(/杀手甲|义体/.test(x.alias)&&/(?:刃臂|右前臂|复合刃|导能缝|刃的边缘)/.test(beat))ids.push(x.id);
            else if(/轿厢/.test(x.alias)&&/(?:轿厢|平台|电梯井)/.test(beat))ids.push(x.id);
            else if(/黑铁刀/.test(x.alias)&&/(?:刀背|黑铁刀|抽刀|刀身)/.test(beat))ids.push(x.id);
        }
        const unique=[...new Set(ids)];
        if(unique.length&&!/@图片\d+/.test(beat))out[i]=unique.map(id=>'@图片'+id).join(' ')+' '+beat;
    }
    // 刃缘点亮与青光反射属于同一个视觉效果阶段。
    for(let i=0;i<out.length-1;i++){
        if(/(?:刃的边缘|刃缘).*(?:亮起|点亮)/.test(out[i])&&/^(?:青光|蓝光|光芒).*(?:反射|映在)/.test(out[i+1])){
            out.splice(i,2,out[i]+'，'+out[i+1]);break;
        }
    }
    if(ending&&!out.some(x=>x.includes(ending)))out.push('镜头最终构图：'+ending);
    return out;
}
function fitBeats(beats,n){
    beats=beats.filter(Boolean);
    if(!beats.length)beats=['（沿用本镜动作描述）'];
    if(beats.length===n)return beats;
    if(beats.length>n){
        // 超出：首末帧保留，中间均匀抽样；被跳过的相邻子镜合并进前一格，动作不丢。
        if(n===1)return [beats.join('；')];
        const idx=Array.from({length:n},(_,i)=>Math.round(i*(beats.length-1)/(n-1)));
        return idx.map((start,i)=>{const end=i<n-1?idx[i+1]:beats.length;return beats.slice(start,Math.max(start+1,end)).join('；');});
    }
    // 不足时不伪造过渡格、不重复画面，明确提示补充动作阶段或减少宫格数。
    throw new Error('本镜只提取到 '+beats.length+' 个独立画面阶段，少于 '+n+' 宫格。请补充动作阶段，或减少本镜宫格数。');
}
function shortText(t,max){t=String(t||'').replace(/\s+/g,' ').trim();return t.length>max?t.slice(0,max-1)+'…':t;}
function cellLabel(i,rows,cols){
    const r=Math.floor(i/cols),c=i%cols;
    if(rows===1&&cols===2)return c?'右':'左';
    if(rows===2&&cols===1)return r?'下':'上';
    if(rows===2&&cols===2)return ['左上','右上','左下','右下'][i];
    if(rows===3&&cols===3)return ['左上','上中','右上','左中','正中','右中','左下','下中','右下'][i];
    return '第 '+(r+1)+' 行第 '+(c+1)+' 列';
}
function boardAssetMap(node){return assetImages(node);}   // 上游资产节点的定稿图（与分镜节点同一套）
function storyboardCellReferences(cells,refs){
    const list=Array.isArray(refs)?refs:[];
    if(!list.length)return cells;
    const assets=list.map((r,i)=>{
        const full=String(r.assetName||'').trim();
        const canonical=full.replace(/[（(【\[].*$/,'').replace(/^(?:角色|人物|主体|道具)[：: ]*/,'').trim();
        const use=String(r.assetUse||'');
        const prop=/(道具|物品|武器|工具|装备)/.test(use+' '+full)||/(松果|刀|剑|枪|弓|栏杆|绞盘|轿厢)/.test(canonical);
        const character=/(角色|人物|主角|动物|生物)/.test(use+' '+full)||(!prop&&/(刺刺|松松|阿蘅|杀手|人物|角色)/.test(canonical));
        const aliases=[canonical];
        if(canonical.length>2)aliases.push(canonical.replace(/^(?:大|小|黑|白|红|蓝|旧|新)/,''));
        return {index:i+1,canonical,prop,character,aliases:[...new Set(aliases)].filter(x=>x.length>=2)};
    });
    const out=[];
    let activeCharacters=[],activeProps=[];
    for(const cell of cells){
        let body=String(cell||'').trim();
        const explicit=[...new Set([...body.matchAll(/@图片(\d+)/g)].map(m=>Number(m[1])).filter(n=>n>=1&&n<=list.length))];
        body=body.replace(/^(?:@图片\d+\s*)+/,'');
        const matched=[];
        for(const asset of assets){
            const alias=asset.aliases.slice().sort((x,y)=>y.length-x.length).find(x=>body.includes(x));
            if(alias)matched.push({asset,alias});
        }
        const hasPlural=/(?:两只|两人|两名|多人|众人|他们|她们|一群)/.test(body);
        const actionLike=/(爬起|背驮|驮着|抖落|转头|竖耳|蓄势|蹬地|蹦|跑|奔跑|跨出|抽出|抽刀|挥|斜劈|贴住|带开|勾起|变形|前倾|失衡|掠过|坠落|消失|探头|站稳|走出|拦住|伸手|抬起|落地|跳起)/.test(body);
        const inferredCharacters=!matched.some(x=>x.asset.character)&&!hasPlural&&actionLike?activeCharacters:[];
        const carriedProps=[];
        if(!hasPlural&&actionLike&&(matched.some(x=>x.asset.character)||inferredCharacters.length)){
            for(const x of activeProps)if(!matched.some(m=>m.asset.index===x.index))carriedProps.push(x);
        }
        const chosen=[...new Map([...matched,...inferredCharacters.map(asset=>({asset,alias:''})),...carriedProps.map(asset=>({asset,alias:''}))].map(x=>[x.asset.index,x])).values()].sort((x,y)=>x.asset.index-y.asset.index);
        const placed=new Set();
        for(const item of chosen.filter(x=>x.alias).sort((x,y)=>body.indexOf(y.alias)-body.indexOf(x.alias))){
            const pos=body.indexOf(item.alias);
            if(pos>=0){
                const before=body.slice(0,pos),after=body.slice(pos+item.alias.length);
                const tag='@图片'+item.asset.index;
                if(!before.slice(-24).includes(tag)){
                    body=before+(before&&!/\s$/.test(before)?' ':'')+tag+' '+(item.asset.canonical||item.alias)+after;
                }
                placed.add(item.asset.index);
            }
        }
        const prefix=[];
        for(const n of explicit)if(!placed.has(n))prefix.push('@图片'+n);
        for(const item of chosen)if(!item.alias&&!carriedProps.some(x=>x.index===item.asset.index)){
            if(!placed.has(item.asset.index)&&!explicit.includes(item.asset.index)){
                prefix.push('@图片'+item.asset.index+(item.asset.canonical?' '+item.asset.canonical:''));
                placed.add(item.asset.index);
            }
        }
        if(prefix.length)body=prefix.join(' ')+' '+body;
        if(carriedProps.length){
            body+='，背驮 '+carriedProps.map(x=>'@图片'+x.index+' '+x.canonical).join('、')+' 保持一致';
        }
        out.push(body);
        const currentChars=chosen.filter(x=>x.asset.character);
        const currentProps=chosen.filter(x=>x.asset.prop);
        if(currentChars.length)activeCharacters=currentChars.map(x=>x.asset);
        if(currentProps.length)activeProps=currentProps.map(x=>x.asset);
    }
    return out;
}
function boardRefs(node,row){
    const assets=boardAssetMap(node),refs=[],missing=[];
    for(const id of row.referenceIds||[]){
        const a=assets.get(id);
        if(!a||a.missing){missing.push(id);continue;}
        refs.push({...a.img,name:id,kind:'image',nodeId:a.row.childId,imageIndex:0,assetName:a.row.name||'',assetUse:a.row.use||''});
    }
    return {refs,missing};
}
// 宫格图通用提示词 + 本镜内容；页面预览与实际生成共用 composeBoardPrompt。
function composeBoardPrompt(node,row,refs,style){
    const cell=node.cellRatio||'16:9';
    const {rows,cols,sheet,n}=boardLayoutOf(row.grid,cell);
    const beatsSrc=splitSubshots(row.prompt);
    // 只有用户明确提供 [Shot N] 子镜结构时才按子镜解析；普通自然语言统一走动作阶段拆解。
    const hasExplicitShots=/\[Shot\s*\d+\]/i.test(String(row.prompt||''));
    // 用户编辑过故事板正文后，以编辑框里的完整文本为准；避免旧的 action 摘要覆盖新提示词。
    const promptEdited=String(row.prompt||'').trim()!==String(row.nl||'').trim();
    const beats=hasExplicitShots&&beatsSrc.length?beatsSrc:splitStoryboardMoments(row.prompt,promptEdited?'':row.action,row);
    if(!beats.length)throw new Error('没有提取到可用的可见动作阶段；请补充分镜正文或动作描述。');
    const cells=fitBeats(beats,n);
    const referencedCells=storyboardCellReferences(cells,refs);
    const styleText=style==='color'
        ?'彩色电影分镜：写实电影感的厚涂质感，接近电影前期的概念关键帧；光源方向明确、明暗对比清晰，色彩只用来交代氛围、时间和主体关系，不要卡通化。'+(node.colorRules?'本片色彩规则：'+shortText(node.colorRules,220)+'。':'')
        :'单色纯线稿分镜：纯二维黑色墨线勾勒，白色背景，只保留轮廓线、结构线、透视线和少量动作线；线条干净明确，必要时用线宽变化区分前后关系。禁止任何彩色、灰色、灰阶、渐变、阴影、明暗排线、黑色填充块、材质纹理、体积渲染、光效、烟雾质感、照片感、厚涂和上色；不要用灰色或黑色块面表现明暗和体积。雨、浪花、烟尘、火焰、能量光只用少量黑色线条或留白符号示意；重点画清楚构图、景别、透视和动作，细节点到为止。';
    const refText=refs.length?'人物、主体、道具和场景的外观以参考图为准（按传入顺序）：'+refs.map((r,i)=>'参考图'+(i+1)+'＝'+r.name+(r.assetName?'「'+shortText(r.assetName,24)+'」':'')).join('；')+'。逐格内容中的 @图片N 表示该格直接使用对应参考图；参考图只用于保持人物、道具或场景外观，不继承参考图原始景别、姿态和构图。':'';
    const info=[row.scene&&'场景：'+shortText(row.scene,160),row.camera&&'机位与景别：'+shortText(row.camera,160),row.continuity&&'起止状态：'+shortText(row.continuity,120)].filter(Boolean).join('；');
    const title='「'+row.id+(row.title?' '+row.title:'')+'」';
    const head=n===1
        ?['【任务】为影视镜头'+title+'画一张单幅关键帧分镜图（不分格、不加格号），用于开拍前核对机位、构图与动作。',
          '【版式】画幅 '+cell+'，画面里不要出现任何文字、字幕、对白框、logo 或水印。']
        :['【任务】为影视镜头'+title+'画一张 '+n+' 宫格分镜故事板（Storyboard Panel Sheet），用于开拍前核对机位、构图与动作调度。',
          '【版式】整张拼图画幅 '+sheet+'，按 '+rows+' 行 × '+cols+' 列均匀排成 '+n+' 个等大的分镜格，每格画幅 '+cell+'；格与格之间用细白缝分隔，四周留窄白边。每格左上角用小号数字标注格号「1」至「'+n+'」，阅读顺序从左到右、从上到下。除格号外不要出现任何文字、字幕、对白框、logo 或水印。'];
    const parts=[...head,'【画风】'+styleText,
        n===1?'【一致性】'+(refText||'人物与场景造型统一、比例准确。')
             :'【一致性】这 '+n+' 格是同一个镜头里按时间先后排列的关键瞬间：同一人物或主体在每一格里的外形、比例、服装和道具保持一致，场景空间与光源方向连贯，镜头轴线不跳。'+refText,
        info&&'【镜头信息】'+info+'。'].filter(Boolean);
    const fixed=parts.join('\n').length+40;
    const per=Math.max(50,Math.floor((BOARD_PROMPT_LIMIT-fixed)/n)-14);
    parts.push(n===1?'【画面内容】'+shortText(cells.join('；'),per)
        :'【逐格内容】\n'+referencedCells.map((c,i)=>'格 '+(i+1)+'（'+cellLabel(i,rows,cols)+'）：'+shortText(c,per)).join('\n'));
    return {prompt:parts.join('\n').slice(0,BOARD_PROMPT_LIMIT),sheet,rows,cols,n,cells:referencedCells};
}

function boardEffective(node,row){
    const o=row?.override||{},b=node.batch||{};
    return {model:o.model||b.model||'',style:o.style||b.style||'mono',resolution:o.resolution||b.resolution||'2k',quality:o.quality||b.quality||'auto',telaMP:o.telaMP??b.telaMP??4,telaLora:o.telaLora??b.telaLora??'',telaLoraStrength:o.telaLoraStrength??b.telaLoraStrength??1};
}
function boardRunSettings(node,row,sheet){
    const e=boardEffective(node,row);
    if(isTelaKey(e.model)){const path=telaPath(e.model);if(!path)throw new Error('没有可用的 H3-tela 图片模型');return {engine:'tela',apiKind:'image',provider_id:'tela',model:path,telaImageCheckpoint:path,telaImageAspect:sheet||'16:9',telaImageMP:Number(e.telaMP)||4,telaImageLora:e.telaLora||'',telaLoraStrength:Number(e.telaLoraStrength??1),count:1,ratio:sheet||'16:9',resolution:e.resolution||'2k'};}
    const m=resolveModel('image',e.model);
    if(!m)throw new Error('请先选择生图模型（API 设置里需要至少一个生图模型）');
    return withQuality(htmlAssetSettings({id:row.id,ratio:sheet,resolution:e.resolution},{provider:m.provider,name:m.name},sheet,e.resolution),e.quality);
}
// 写进制作包「故事板」文件夹的文件名：镜号_宫格数_行x列_画风，例如 S001_9宫格3x3_单色线稿.png
function boardFileId(row){
    const l=boardLayoutOf(row.genGrid||row.grid),style=BOARD_STYLE_NAME[row.genStyle]||'单色线稿';
    return `${row.id}_${l.n}宫格${l.rows}x${l.cols}_${style}`;
}
async function boardExecute(node,row){
    let child=childOf(row);
    if(!child){child=makeImageChild(node,row);row.childId=child.id;}
    const key=layoutKey(row.grid,node.cellRatio);
    if(!key)throw new Error('请先选择宫格版式（4 宫格 2×2、6 宫格 2×3、8 宫格 2×4 / 4×2、9 宫格 3×3）');
    row.grid=key;
    if(!String(row.prompt||row.nl||row.action||'').trim())throw new Error('这一镜没有分镜提示词，无法拼宫格图');
    const e=boardEffective(node,row);
    const {refs,missing}=boardRefs(node,row);
    const built=composeBoardPrompt(node,row,refs,e.style);
    child.runSettings=settingsForStorage(boardRunSettings(node,row,built.sheet));
    child.promptDraftText=built.prompt;
    child.promptDraftHtml=promptHtmlWithMentionTokens(built.prompt,refs)||escapeHtml(built.prompt);
    child.promptDraftTouched=true;child.runPromptRefs=refs;
    row.error='';row.pinned=false;row.queued=false;
    row.refWarning=missing.length?`参考资产 ${missing.join('、')} 还没有定稿图，本次没带上`:'';
    await runCascadeStepIntoNode(child,child,refs,null);
    const latest=latestOf(child);
    if(!latest)throw new Error('任务没有返回图片');
    row.chosenUrl=latest.url;row.genGrid=key;row.genStyle=e.style;
    // 记住每张图的版式和画风（重新挑选历史图时，文件名跟着这张图走）。
    row.genMeta={...(row.genMeta||{}),[latest.url]:{grid:key,style:e.style}};
}
function boardPreviewContent(node,row){
    try{
        const e=boardEffective(node,row),{refs,missing}=boardRefs(node,row);
        const built=composeBoardPrompt(node,row,refs,e.style);
        const cells=built.cells||[];
        const missingHtml=missing.length?'<div class="pk-file err">以下参考资产尚未定稿，本次生成不会带入：'+esc(missing.join('、'))+'</div>':'';
        const beatHtml='<div class="pk-note">逐格拆解 · '+cells.length+' / '+built.n+' 格</div><ol class="pk-board-beats">'+cells.map((x,i)=>'<li><b>格 '+(i+1)+'：</b>'+esc(x)+'</li>').join('')+'</ol>';
        return missingHtml+beatHtml+'<div class="pk-note">最终发送给生图模型的完整提示词</div><textarea class="pk-board-prompt-text" readonly spellcheck="false" aria-label="最终发送给生图模型的完整提示词" style="display:block;width:100%;min-height:240px;max-height:60vh;box-sizing:border-box;resize:vertical;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text;-webkit-user-select:text;cursor:text;pointer-events:auto">'+esc(built.prompt)+'</textarea><div class="pk-acts"><button type="button" data-pk="copy-board-prompt">复制完整提示词</button></div>';
    }catch(err){
        return '<div class="pk-file err">暂时无法拼接提示词：'+esc(err?.message||String(err))+'</div>';
    }
}
function boardRowHtml(node,row){
    const b=busy(row),o=row.override||{};
    const key=layoutKey(row.grid,node.cellRatio);
    const refs=`<input class="pk-refs" data-pk-field="refs" value="${esc((row.referenceIds||[]).join(', '))}" placeholder="引用的资产，如 P1, P2" title="生成宫格图时作为参考图的资产编号（来自连进来的资产节点），按顺序" spellcheck="false">`;
    const gridSel=`<select data-pk-field="grid" title="本镜故事板的宫格版式（行×列）">${BOARD_LAYOUTS.map(l=>`<option value="${l.key}" ${l.key===key?'selected':''}>${layoutLabel(l.key)}</option>`).join('')}${key?'':'<option value="" selected>选择宫格版式</option>'}</select>`;
    const styleSel=`<span class="pk-board-style">${selectHtml('data-pk-row="style" aria-label="画风" title="选择画风"',SHOT_BOARD_STYLES,o.style||'',{follow:true,followLabel:'画风·批量跟随',label:x=>`画风·${x.label}`})}</span>`;
    const chosenMeta=row.genMeta?.[row.chosenUrl];
    const boardPreview=boardPreviewContent(node,row);
    return `<div class="pk-row" data-row="${esc(row.id)}">
      <div class="pk-left"><div class="pk-head">${pickBox(node,row)}<span class="pk-idin pk-idfix" title="镜号（与分镜节点对应）">${esc(row.id)}</span><input class="pk-name" data-pk-field="title" value="${esc(row.title||'')}" placeholder="镜头标题" spellcheck="false">${gridSel}${styleSel}${refs}</div>
        <textarea class="pk-prompt" data-pk-field="prompt" spellcheck="false" aria-label="完整分镜提示词" placeholder="写这个镜头的完整分镜提示词，可直接修改">${esc(row.prompt||row.nl||row.action||'')}</textarea>
        <div class="pk-dirty" ${row.fromPack&&packLinked(node)&&(row.prompt||'')!==(row.savedPrompt||'')?'':'hidden'}>已修改；重新载入会恢复制作包里的故事板提示词</div>
        <div class="pk-note">宫格图提示词由节点按上面的分镜内容自动拼写，${key?`本镜 ${layoutLabel(key)}（${boardLayoutOf(key,node.cellRatio).rows} 行 ${boardLayoutOf(key,node.cellRatio).cols} 列）`:'请先选宫格版式'}。</div>
        <details class="pk-board-preview"><summary style="cursor:pointer;user-select:none">查看最终拼接提示词与逐格拆解</summary><div class="pk-board-preview-content" data-board-preview-content>${boardPreview}</div></details>
        ${row.refWarning?`<div class="pk-file err">${esc(row.refWarning)}</div>`:''}</div>
      <div class="pk-right">${boxHtml(row)}
        <div class="pk-set pk-board-set">
          <label>本镜模型${selectHtml('data-pk-row="model" title="本镜的生图模型"',imageModels(),o.model||'',{follow:true})}</label>
          ${isTelaKey(boardEffective(node,row).model)?telaImagePackControls('row',boardEffective(node,row),true):`<label>本镜分辨率${selectHtml('data-pk-row="resolution" title="本镜的分辨率"',IMG_RES,o.resolution||'',{follow:true,label:v=>v.toUpperCase()})}</label>`}
          ${isTelaKey(boardEffective(node,row).model)?'':(()=>{const q=qualityRowHtml(node,row,boardEffective(node,row).model);return q?`<label>本镜画质${q}</label>`:'';})()}
        </div>
        <div class="pk-acts">${pkAction('run',mediaHistory(childOf(row)).length?'重新生成':'生成宫格图',mediaHistory(childOf(row)).length?'refresh-cw':'image',b?'disabled':'')}${b&&smartCanCancelWaiting(childOf(row))?pkAction('cancel','取消','x'):''}</div>
        ${chosenMeta?`<div class="pk-note">当前定稿：${layoutLabel(layoutKey(chosenMeta.grid,node.cellRatio))} · ${BOARD_STYLE_NAME[chosenMeta.style]||''}</div>`:''}
        ${candsHtml(row)}${fileState(node,row,DIRS.boards)}
      </div></div>`;
}
function boardBody(node){
    syncRows(node);
    // 旧版本建的故事板行没有记「页面原文」：关联了制作包的，以当前内容为准（之后修改才算未保存）。
    if(packLinked(node))(node.rows||[]).forEach(r=>{if(r.savedPrompt===undefined){r.savedPrompt=r.prompt||'';r.fromPack=true;}});
    const all=workRows(node),done=all.filter(r=>rowDone(node,r)).length,b=node.batch||{};
    const running=runs.has(node.id),dirty=dirtyRows(node).length;
    const params=`<label>默认画风${selectHtml('data-pk-batch="style"',BOARD_STYLES,b.style||'mono')}</label>
        <label>模型${selectHtml('data-pk-batch="model"',imageModels(),b.model||'')}</label>
        ${isTelaKey(b.model)?telaImagePackControls('batch',b):`<label>分辨率${selectHtml('data-pk-batch="resolution"',IMG_RES,b.resolution||'2k',{label:v=>v.toUpperCase()})}</label>${qualityBatchHtml(node)}`}
        ${isTelaKey(b.model)?'<span class="pk-note">本机 GPU 队列：1</span>':`<label>并发${selectHtml('data-pk-batch="concurrency"',['1','2','3','4','5'],String(node.concurrency||3))}</label>`}
        <button type="button" data-pk="follow-all" title="清除每条的单独设置">全部跟随批量</button>`;
    const actions=`${linkBar(node)}${fitToggle(node)}
        ${downstream(node,'pack-shots').length?'<button type="button" data-pk="sync-board" title="按连着的分镜节点补上新镜头、更新提示词（已生成的宫格图保留）">从分镜同步</button>':''}
        ${reloadButton(node)}
        ${packLinked(node)?'<span class="pk-note" title="故事板提示词只用于生图，不会覆盖 H3 视频提示词">故事板提示词独立于视频提示词</span>':''}
        ${pickButtons(node)}
        <button type="button" class="pk-primary pk-run" data-pk="${running?'stop':'run-all'}"><i data-lucide="${running?'square':'image'}" aria-hidden="true"></i><span>${running?(runs.get(node.id)?.stop?'正在收尾…':'停止排队'):runLabel(node,'一键生成宫格图')}</span></button>`;
    const noAssets=!upstream(node,'pack-assets').length?'<div class="pk-hint">提示：把资产节点连到故事板节点，宫格图会参考定稿的资产图（人物、机甲、场景外观更准）。</div>':'';
    const hint=downstream(node,'pack-shots').length?'':'<div class="pk-hint">把故事板节点连到分镜节点，并在分镜节点勾选「用故事板引导构图」，生成视频时会把这一镜的宫格图作为最后一张参考图。</div>';
    return `<div class="pk" data-pack="${esc(node.id)}">${bar(node,{summary:`故事板节点 · 已定稿 ${done} / ${all.length} · 每镜一张宫格图，用来在生成视频前核对构图${node.allDone&&packLinked(node)?' · 已全部写入「'+DIRS.boards+'」':''}`,params,actions})}${noAssets}${hint}
      <div class="pk-list">${rowsHtml(node,r=>boardRowHtml(node,r))||'<div class="pk-note">还没有分镜。把分镜节点上的「＋ 故事板节点」点一下即可按分镜生成。</div>'}</div></div>`;
}
// 由分镜数据（导入的制作包，或现有分镜节点的行）生成故事板行。
function boardRowFromShot(s,assetIds,cellRatio='16:9'){
    const id=String(s.id||'').trim();if(!id)return null;
    const refs=(Array.isArray(s.references)?s.references:(s.refs||[]).filter(r=>r.type==='asset').map(r=>r.id)).map(x=>String(x||'').trim()).filter(x=>x&&(!assetIds||assetIds.has(x)));
    const prompt=String(s.nl_prompt_zh||s.nl||s.boardPrompt||s.board_prompt_zh||'');
    const boardBrief=String(s.board_prompt_zh||'');
    // 没有宫格数（或不是数字）时按子镜数估算：≤4 个子镜 4 宫格，依次往上，最多 9 宫格。
    const grid=layoutKey(s.board_grid_count??s.gridCount,cellRatio)||layoutKey(Math.max(4,splitStoryboardMoments(prompt,s.action,s).length),cellRatio);
    return {id,title:String(s.title||''),grid,prompt,nl:String(s.nl_prompt_zh||s.nl||''),boardBrief,camera:String(s.camera||''),scene:String(s.scene||''),action:String(s.action||''),continuity:String(s.continuity||''),
        referenceIds:[...new Set(refs)],kind:'board',override:null};
}
function creativeText(project){
    const c=project?.creative_approach;
    if(!c)return '';
    if(typeof c==='string')return c;
    try{const vals=[];(function walk(v){if(typeof v==='string'){if(/色|光|调/.test(v))vals.push(v);}else if(v&&typeof v==='object')Object.values(v).forEach(walk);})(c);return vals.join('；');}catch(_){return '';}
}
// 分镜节点上的「＋ 故事板节点」：按当前镜头建故事板，并接好 资产→故事板→分镜。宫格数尽量从制作包 02 页读取。
async function createBoardForShots(shotsNode){
    const existing=upstream(shotsNode,'pack-board')[0];
    if(existing){selectedId=existing.id;render();toast('已经连着一个故事板节点');return existing;}
    let project=null;
    if(shotsNode.pack?.folder){
        try{
            const d=await api('local-import',{path:shotsNode.pack.folder});
            const page=(shotsNode.pack.page&&(d.files||[]).find(f=>f.path===shotsNode.pack.page))||(d.files||[]).find(f=>/分镜列表|shotlist/i.test(f.path)&&/\.html?$/i.test(f.path))||(d.files||[]).find(f=>f.path===d.html);
            if(page?.url)project=parseProject(await (await fetch(page.url)).text());
        }catch(_){}
    }
    const shotsById=new Map((project?.shots||[]).filter(s=>s&&s.id).map(s=>[String(s.id),s]));
    const assetsNode=upstream(shotsNode,'pack-assets')[0];
    const assetIds=assetsNode?new Set((assetsNode.rows||[]).map(r=>r.id)):null;
    pushUndo();
    const m=defaultImageModel();
    const board=newNode('pack-board',{customTitle:`故事板节点 · ${shotsNode.pack?.title||''}`.replace(/ · $/,''),title:'故事板',batch:{model:m?.key||'',style:'mono',resolution:'2k'},concurrency:3,
        cellRatio:shotsNode.batch?.ratio||project?.aspect_ratio||'16:9',colorRules:creativeText(project),x:shotsNode.x,y:shotsNode.y+Math.max(600,layout(shotsNode).height+120)});
    if(shotsNode.pack)board.pack={...shotsNode.pack};
    for(const r of workRows(shotsNode)){
        const src=shotsById.get(r.id)||{};
        const row=boardRowFromShot({...src,id:r.id,title:r.title||src.title,nl:r.boardPrompt||src.nl_prompt_zh||src.nl||'',action:r.boardAction||src.action||'',camera:r.boardCamera||src.camera||'',scene:r.boardScene||src.scene||'',continuity:r.boardContinuity||src.continuity||'',refs:r.refs,references:Array.isArray(src.references)?src.references:undefined,board_grid_count:src.board_grid_count??r.boardGridCount??r.gridCount},assetIds,board.cellRatio);
        if(!row)continue;
        // 页面原文：读到了制作包页面就用页面里的分镜提示词，否则用分镜节点记下的原文（用于判断「未保存的修改」）。
        if(shotsNode.pack){row.fromPack=true;row.savedPrompt=row.prompt;}
        const c=makeImageChild(board,row);row.childId=c.id;board.rows.push(row);
    }
    nodes.push(board);
    if(assetsNode)linkNodes(assetsNode,board);
    linkNodes(board,shotsNode);
    shotsNode.batch={...(shotsNode.batch||{}),useBoard:true};
    selectedId=board.id;selectedIds=[];
    render();scheduleSave();
    toast(`已创建故事板节点（${board.rows.length} 镜${project?'，宫格数取自制作包':'，宫格数按子镜数估算，可逐条修改'}），并已在分镜节点勾选「用故事板引导构图」`);
    return board;
}
// ---- 分镜节点使用故事板：把本镜的定稿宫格图追加为最后一张参考图，并在提示词末尾说明它的用途 ----
function shotBoardRow(node,row){
    for(const bn of upstream(node,'pack-board')){const r=rowById(bn,row.id);if(r)return {board:bn,row:r};}
    return null;
}
function shotUsesBoard(node,row){
    const value=row?.override?.useBoard;
    const enabled=typeof value==='boolean'?value:Boolean(node.batch?.useBoard);
    return enabled&&upstream(node,'pack-board').length>0;
}
function shotBoardMedia(node,row){
    if(!shotUsesBoard(node,row))return {};
    const hit=shotBoardRow(node,row);
    if(!hit)return {};                               // 这一镜没有故事板：照常生成
    const m=chosenMedia(hit.row);
    if(!m?.url)return {problem:`本镜的故事板宫格图（${row.id}）还没生成；先在故事板节点生成，或把本镜「故事板」设为「关闭」`};
    const meta=hit.row.genMeta?.[m.url]||{grid:hit.row.genGrid||hit.row.grid,style:hit.row.genStyle};
    return {media:{...m,name:`故事板 ${row.id}`,kind:'image',boardGrid:boardLayoutOf(meta.grid,hit.board.cellRatio).n}};
}
function boardChip(node,row){
    if(!upstream(node,'pack-board').length)return '';
    const value=row.override?.useBoard;
    const mode=typeof value==='boolean'?(value?'on':'off'):'';
    const control=`<label class="pk-check pk-board-control">🧩 故事板${selectHtml('data-pk-row="useBoard" aria-label="本镜故事板" title="只设置这一镜是否使用故事板参考图"',[
        {key:'',label:'跟随批量（'+(node.batch?.useBoard?'开':'关')+'）'},
        {key:'on',label:'开启'},{key:'off',label:'关闭'}
    ],mode)}</label>`;
    if(!shotUsesBoard(node,row))return control;
    const hit=shotBoardRow(node,row);
    if(!hit)return control+'<span class="pk-note">本镜无故事板</span>';
    return control+(chosenMedia(hit.row)?.url?'<span class="pk-ref pk-board-chip" title="生成视频时作为最后一张参考图，只引导构图">已定稿</span>'
        :'<span class="pk-ref pk-board-chip is-missing" title="故事板节点里这一镜还没有定稿宫格图">未生成</span>');
}
function boardPromptSuffix(isH3,picIndex,grid){
    const g=grid>1?`${grid} 宫格`:'单张';
    return isH3
        ?`\nstoryboard_reference: <Picture ${picIndex}> 是本镜头的${g}故事板（${grid>1?'从左到右、从上到下为时间顺序，':''}仅用于引导构图、机位、景别、主体站位与动作节奏）；不要把宫格分割线、格号或线稿/分镜画风画进视频，人物、机甲与场景的外观以其它参考图为准。`
        :`\n图片${picIndex}是本镜头的${g}故事板${grid>1?'，从左到右、从上到下是时间顺序':''}，只用来参考构图、机位、景别、人物站位和动作的先后节奏；视频里不要出现宫格分割线、格号或线稿画风，人物和场景的外观以其它参考图为准。`;
}

// 故事板节点「从分镜同步」：按连着的分镜节点补上新镜头、更新已有镜头的提示词与标题（宫格数、参考资产和已生成的图都保留）。
function syncBoardFromShots(board){
    const shots=downstream(board,'pack-shots')[0];
    if(!shots){toast('先把故事板节点连到分镜节点');return;}
    const assetsNode=upstream(board,'pack-assets')[0]||upstream(shots,'pack-assets')[0];
    const assetIds=assetsNode?new Set((assetsNode.rows||[]).map(r=>r.id)):null;
    pushUndo();let added=0,updated=0;
    for(const r of workRows(shots)){
        const ex=rowById(board,r.id);
        if(ex){const nextPrompt=r.boardPrompt||r.prompt||'';if((ex.prompt||'')!==nextPrompt||(ex.title||'')!==(r.title||'')){ex.prompt=nextPrompt;ex.title=r.title||ex.title;updated++;}continue;}
        const row=boardRowFromShot({id:r.id,title:r.title,nl_prompt_zh:r.boardPrompt,prompt_zh:r.prompt,refs:r.refs,gridCount:r.gridCount},assetIds,board.cellRatio);
        if(!row)continue;const c=makeImageChild(board,row);row.childId=c.id;board.rows.push(row);added++;
    }
    const order=workRows(shots).map(r=>r.id);
    board.rows.sort((a,b)=>{const i=order.indexOf(a.id),j=order.indexOf(b.id);return (i<0?1e9:i)-(j<0?1e9:j);});
    board.allDone=false;render();scheduleSave();
    toast(`已从分镜同步：新增 ${added} 镜，更新 ${updated} 镜`);
}

/* ================= 合并节点 ================= */
/* ffmpeg is needed only for merging: detect it, and download it on the user's click if missing. */
const ff={checked:false,loading:false,found:false,version:'',install:{status:'idle'},timer:0};
async function ffRefresh(){
    if(ff.loading)return;ff.loading=true;
    try{
        const r=await fetch('/api/canvas-agent/pack/ffmpeg');const d=await r.json();
        Object.assign(ff,{checked:true,found:Boolean(d.found),version:d.version||'',path:d.path||'',broken:Array.isArray(d.broken)?d.broken:[],install:d.install||{status:'idle'}});
    }catch(_){ff.checked=true;}
    finally{ff.loading=false;}
    const busy=['downloading','installing'].includes(ff.install?.status);
    clearTimeout(ff.timer);if(busy)ff.timer=setTimeout(ffRefresh,1000);
    if(nodes.some(n=>n.type==='pack-merge'))render();
}
async function ffInstall(){
    try{
        const r=await fetch('/api/canvas-agent/pack/ffmpeg/install',{method:'POST'});const d=await r.json().catch(()=>({}));
        if(!r.ok)throw new Error(d.detail||'无法开始下载');
        if(d.found)toast('电脑上已经有 ffmpeg，不需要下载');
    }catch(e){toast(e.message||String(e));}
    ff.install={status:'downloading',progress:0,message:'准备下载…'};render();ffRefresh();
}
function ffHtml(){
    if(!ff.checked){if(!ff.loading)later(ffRefresh);return '<div class="pk-ff">正在检测 ffmpeg…</div>';}
    const st=ff.install||{};
    if(['downloading','installing'].includes(st.status))return `<div class="pk-ff">${esc(st.message||'正在下载 ffmpeg…')} ${Math.round((st.progress||0)*100)}%<div class="pk-ffbar"><i style="width:${Math.round((st.progress||0)*100)}%"></i></div></div>`;
    if(ff.found)return `<div class="pk-ff ok" title="${esc(ff.path||'')}">✓ ffmpeg 可用${ff.version?' · '+esc(ff.version.replace(/^ffmpeg version\s*/,'').split(' ')[0]):''}</div>`;
    // 电脑上有 ffmpeg.exe 但运行不了（下载不完整、版本不对，Windows 会提示「不支持的16位应用程序」）：说清楚是哪个文件。
    const broken=(ff.broken||[])[0];
    return `<div class="pk-ff err">${broken?`电脑上的 ffmpeg 无法运行（可能下载不完整或版本不对）：<span title="${esc(broken)}">${esc(broken)}</span>。请重新下载安装，合并视频需要它。`:'电脑上没有检测到 ffmpeg，合并视频需要它。'}<button type="button" data-pk="ff-install">自动下载 ffmpeg（约 29 MB）</button><button type="button" data-pk="ff-recheck">重新检测</button>${st.status==='failed'?`<div>上次下载失败：${esc(st.message||'')}</div>`:''}</div>`;
}
function mergeClips(node){
    const out=[];
    for(const sn of upstream(node,'pack-shots')){
        for(const r of sn.rows||[]){
            const key=sn.id+':'+r.id,media=chosenMedia(r);
            if(r.skip&&!media?.url)continue;   // 跳过且没有视频的镜头不参与合并
            out.push({key,shotNode:sn,row:r,media});
        }
    }
    const order=node.order||[];
    out.sort((a,b)=>{const ia=order.indexOf(a.key),ib=order.indexOf(b.key);if(ia<0&&ib<0)return 0;if(ia<0)return 1;if(ib<0)return -1;return ia-ib;});
    return out;
}
// 正在合并的节点只记在本次页面里：画布在合并中途被关闭 / 刷新后，保存下来的「合并中」不能让按钮一直变灰。
const mergingNow=new Set();
function mergeBody(node){
    if(node.merging&&!mergingNow.has(node.id))node.merging=false;
    const clips=mergeClips(node),ex=new Set(node.excluded||[]);
    const used=clips.filter(c=>!ex.has(c.key)),missing=used.filter(c=>!c.media?.url);
    const o=node.options||{};
    const results=node.results||[];
    const running=Boolean(node.merging);
    const list=clips.map((c,i)=>`<div class="pk-clip ${ex.has(c.key)?'off':''}" data-clip="${esc(c.key)}"><span class="pk-num">${i+1}</span><input type="checkbox" data-pk-clip-on ${ex.has(c.key)?'':'checked'} title="是否合并这个镜头"><b>${esc(c.row.id)}</b><span class="pk-ctitle">${esc(c.row.title||'')}</span>${c.media?.url?thumbImg({...c.media,kind:'video'},240):'<span class="pk-file err">还没有定稿视频</span>'}<span class="pk-updown"><button type="button" data-pk="clip-up">↑</button><button type="button" data-pk="clip-down">↓</button></span></div>`).join('');
    const result=results[0];
    return `<div class="pk" data-pack="${esc(node.id)}">
      ${bar(node,{title:'合并节点',summary:upstream(node,'pack-shots').length?`${used.length} 个镜头参与合并${missing.length?`，其中 ${missing.length} 个还没有定稿视频`:''}`:'把分镜节点连到这里',
        actions:`<button type="button" class="pk-primary pk-run" data-pk="merge" ${running||!used.length?'disabled':''}><i data-lucide="${running?'loader-2':'film'}" aria-hidden="true"></i><span>${running?'合并中…':'一键合并'}</span></button>`,
        params:`<label>转场${selectHtml('data-pk-opt="transition"',[{key:'cut',label:'硬切'},{key:'fade',label:'交叉淡化'}],o.transition||'cut')}</label>
        ${(o.transition||'cut')==='fade'?`<label>淡化秒数<input type="number" min="0.1" max="2" step="0.1" data-pk-opt-num="fade" value="${esc(o.fade||0.5)}"></label>`:''}
        <label>声音${selectHtml('data-pk-opt="audio"',[{key:'keep',label:'保留每个镜头的声音'},{key:'mute',label:'静音'}],o.audio||'keep')}</label>
        <label>背景音乐<button type="button" data-pk="music">${o.music?.name?esc(o.music.name):'选择音乐'}</button>${o.music?'<button type="button" class="pk-mini" data-pk="music-clear" title="去掉背景音乐">×</button>':''}</label>
        ${o.music?`<label>音乐音量<input type="number" min="0" max="2" step="0.1" data-pk-opt-num="musicVolume" value="${esc(o.musicVolume??0.3)}"></label>`:''}
        <label>分辨率${selectHtml('data-pk-opt="resolution"',[{key:'first',label:'跟随第一个镜头'},{key:'1080p',label:'1080P'},{key:'720p',label:'720P'}],o.resolution||'first')}</label>`})}
      <div class="pk-merge"><div class="pk-list pk-clips">${list||'<div class="pk-note">连接分镜节点后，这里会按镜头顺序列出定稿视频。</div>'}</div>
        <div class="pk-out">${result?`${mediaTag(result,'pk-final')}<div class="pk-file ok">✓ ${esc(result.name||'成片')}${result.pack_path?` · 已保存到 ${esc(result.pack_path)}`:''}</div>`:'<div class="pk-empty">合并后的成片显示在这里</div>'}
        ${ffHtml()}
        ${node.mergeError?`<div class="pk-file err">${esc(node.mergeError)}</div>`:''}
        ${results.length>1?`<div class="pk-cands">${results.slice(0,8).map((m,i)=>`<button type="button" class="pk-cand ${i===0?'on':''}" data-pk-result="${i}" title="${esc(m.name||'')}">${thumbImg({...m,kind:'video'},200,{view:false})}</button>`).join('')}</div>`:''}</div></div></div>`;
}
async function runMerge(node){
    const clips=mergeClips(node),ex=new Set(node.excluded||[]);
    const used=clips.filter(c=>!ex.has(c.key));
    if(!used.length){toast('没有可合并的镜头');return;}
    const missing=used.filter(c=>!c.media?.url);
    if(missing.length){toast('这些镜头还没有定稿视频：'+missing.map(c=>c.row.id).join('、')+'。可以先生成，或取消勾选再合并');return;}
    if(ff.checked&&!ff.found){
        if(['downloading','installing'].includes(ff.install?.status)){toast('ffmpeg 还在下载，装好后再合并');return;}
        const why=(ff.broken||[]).length?`电脑上的 ffmpeg 无法运行（${ff.broken[0]}），可能下载不完整或版本不对。`:'电脑上没有 ffmpeg，';
        if(confirm(why+'合并视频需要它。现在自动下载安装吗？（约 29 MB，装到画布目录 app\\ffmpeg 里）'))ffInstall();
        return;
    }
    const o=node.options||{};
    const pack=used.map(c=>c.shotNode).find(n=>packLinked(n))?.pack;
    node.merging=true;node.mergeError='';mergingNow.add(node.id);render();
    try{
        const d=await api('merge',{clips:used.map(c=>({url:c.media.url,name:c.row.id})),transition:o.transition||'cut',fade:Number(o.fade)||0.5,
            audio:o.audio||'keep',music_url:o.music?.url||'',music_volume:Number(o.musicVolume??0.3),resolution:o.resolution||'first',
            pack_id:pack?.pack_id||'',title:pack?.title||node.title||'成片'});
        node.results=[{url:d.url,name:d.name,kind:'video',pack_path:d.pack_path||''},...(node.results||[])].slice(0,20);
        toast('合并完成'+(d.pack_path?'，已保存到制作包「'+DIRS.final+'」':''));
    }catch(e){node.mergeError=e.message||String(e);toast('合并失败：'+node.mergeError);if(/ffmpeg/.test(node.mergeError)){ff.checked=false;ffRefresh();}}
    finally{node.merging=false;mergingNow.delete(node.id);if(nodes.includes(node)){render();scheduleSave();}}
}

/* ================= running (assets & shots) ================= */
function prerequisites(node,row){
    if(node.type==='pack-board')return {};   // 缺定稿的参考资产只降级（不带上），不阻止生成
    if(node.type==='pack-assets'){
        for(const id of row.referenceIds||[]){const d=assetDep(node,id);if(d.error)return d.wait?{wait:d.error}:{error:d.error};}
        return {};
    }
    const {problems}=shotRefs(node,row);
    if(problems.length)return {error:problems[0]};
    const bm=shotBoardMedia(node,row);if(bm.problem)return {error:bm.problem};
    if(isH3Engine(shotEffective(node,row).engine)&&shotTransition(node,row)==='continue'){
        const prev=previousShot(node,row);
        if(prev&&!chosenMedia(prev)?.url)return {wait:`接续需要上一镜（${prev.id}）先生成定稿视频`,blocker:prev.id};
    }
    return {};
}
async function execute(node,row){return node.type==='pack-assets'?assetExecute(node,row):node.type==='pack-board'?boardExecute(node,row):shotExecute(node,row);}
function cancelQueuedRow(node,row){
    if(!runs.get(node.id)?.waiting.delete(row))return;
    row.queued=false;liveQueued.delete(row);render();scheduleSave();toast('已取消排队');
}
async function runOne(node,row){
    if(busy(row)||row.queued){toast(row.queued?'这一条已在队列中':'这一条正在生成');return;}
    if(row.skip){row.skip=false;scheduleSave();}   // 跳过的镜头单独点「生成」：取消跳过再生成
    const p=prerequisites(node,row);
    if(node.type==='pack-shots'&&isH3Engine(shotEffective(node,row).engine)){
        // A continuation can wait for its predecessor if that shot is already
        // generating or queued. Validate its final output again before launch.
        const blocker=p.blocker?rowById(node,p.blocker):null;
        if(p.error||(p.wait&&!(blocker&&(busy(blocker)||blocker.queued)))){
            row.error=(p.error||p.wait)+'，请先处理';render();toast(row.error);return;
        }
        await runAll(node,[row]);return;
    }
    // 被参考图等前置条件拦下时，原因留在这一格里（只弹提示的话一闪就没，看起来像「点了没反应」）。
    if(p.error||p.wait){row.error=(p.error||p.wait)+'，请先处理';render();toast(row.error);return;}
    try{
        if(node.type==='pack-assets')assetRunSettings(node,row);
        if(node.type==='pack-board')boardRunSettings(node,row,'1:1');
        row.error='';row.queued=true;liveQueued.add(row);render();
        await execute(node,row);
    }catch(e){if(!e?.smartWaitCancelled)row.error=e.message||String(e);}
    finally{row.queued=false;if(nodes.includes(node)){render();scheduleSave();}}
}
/* 批量选择状态下点「一键运行」：只运行勾选的镜头（已定稿的也重新生成，勾选的跳过镜头取消跳过）；开始后退出批量选择。 */
function runPicked(node){
    const ids=pickedOf(node),rows=workRows(node).filter(r=>ids.has(r.id));
    if(!rows.length){toast('没有勾选任何条目');return;}
    const todo=rows.filter(r=>!busy(r)&&!r.queued);
    if(!todo.length){toast('勾选的都在生成或排队中');return;}
    if(node.type==='pack-shots'&&!todo.every(r=>shotEffective(node,r).engine)){toast('请先选择视频模型');return;}
    todo.forEach(r=>{r.skip=false;});
    ids.clear();pickMode.delete(node.id);
    runAll(node,todo);
    toast(`已开始运行勾选的 ${todo.length} 个${node.type==='pack-shots'?'镜头':node.type==='pack-board'?'宫格图':'资产'}${rows.length>todo.length?`（${rows.length-todo.length} 个正在生成或排队，已略过）`:''}`);
}
async function runAll(node,requestedRows=null){
    const todo=(requestedRows||workRows(node).filter(r=>!r.chosenUrl&&!r.skip)).filter(r=>!busy(r)&&!r.queued);
    const existing=runs.get(node.id);
    if(existing){
        if(existing.stop){toast('队列正在停止，请稍后再加入');return;}
        todo.forEach(r=>{existing.waiting.add(r);existing.todo.add(r);r.queued=true;liveQueued.add(r);r.error='';});
        render();scheduleSave();
        if(requestedRows&&todo.length)toast('已加入 H3 队列，等待前面的任务完成');
        return;
    }
    if(!todo.length){toast('没有待生成的项目：已定稿或正在生成的会跳过；要换结果请点单条的「重新生成」');return;}
    if(node.type==='pack-assets'){try{todo.forEach(r=>assetRunSettings(node,r));}catch(e){toast(e.message);return;}}
    else if(node.type==='pack-board'){try{todo.forEach(r=>boardRunSettings(node,r,'1:1'));}catch(e){toast(e.message);return;}}
    else if(!shotEffective(node,todo[0]).engine&&todo.every(r=>!shotEffective(node,r).engine)){toast('请先选择视频模型');return;}
    const state={stop:false,waiting:new Set(todo),todo:new Set(todo)};runs.set(node.id,state);
    const limit=Math.max(1,Math.min(10,Number(node.concurrency)||(node.type==='pack-assets'||node.type==='pack-board'?3:1)));
    const waiting=state.waiting,running=new Map(),failed=new Set();let ok=0;
    // Local H3 renders on the user's own GPU: one video at a time, the rest wait in order.
    const isLocalH3=row=>(node.type==='pack-shots'&&(isH3Engine(shotEffective(node,row).engine)||isTelaKey(shotEffective(node,row).engine)))||(node.type==='pack-assets'&&isTelaKey(assetEffective(node,row).model))||(node.type==='pack-board'&&isTelaKey(boardEffective(node,row).model));
    const runningH3=new Set();
    todo.forEach(r=>{r.queued=true;liveQueued.add(r);r.error='';});
    render();
    try{
        while(waiting.size||running.size){
            if(!nodes.includes(node))state.stop=true;
            if(!state.stop){
                for(const row of [...waiting]){
                    if(running.size>=limit)break;
                    if(isLocalH3(row)&&(runningH3.size||workRows(node).some(r=>r!==row&&isLocalH3(r)&&busy(r))))continue;
                    const p=prerequisites(node,row);
                    if(p.wait){
                        const blockers=(p.blocker?[p.blocker]:(row.referenceIds||[])).map(id=>rowById(node,id)).filter(Boolean);
                        if(blockers.some(d=>(waiting.has(d)||running.has(d.id))&&!failed.has(d.id)))continue;
                        p.error=p.wait;
                    }
                    if(p.error){waiting.delete(row);failed.add(row.id);row.queued=false;row.error=p.error+'，本条没有提交';continue;}
                    waiting.delete(row);
                    if(isLocalH3(row))runningH3.add(row.id);
                    running.set(row.id,Promise.resolve().then(()=>execute(node,row)).then(()=>{ok++;},e=>{if(!e?.smartWaitCancelled){failed.add(row.id);row.error=e.message||String(e);}}).finally(()=>{row.queued=false;running.delete(row.id);runningH3.delete(row.id);scheduleSave();}));
                }
            }
            if(running.size)await Promise.race([...running.values()]);
            else if(!state.stop&&waiting.size&&workRows(node).some(r=>isLocalH3(r)&&busy(r)))await new Promise(resolve=>setTimeout(resolve,500));
            else break;
        }
        toast(`运行结束：成功 ${ok}，失败 ${failed.size}${waiting.size?`，未提交 ${waiting.size}`:''}`);
    }finally{
        state.todo.forEach(r=>{r.queued=false;liveQueued.delete(r);});runs.delete(node.id);
        if(nodes.includes(node)){render();scheduleSave();}
    }
}
async function savePrompts(node){
    if(node.type==='pack-board'){toast('故事板提示词不会写入 prompt_zh，以免覆盖 H3 视频提示词');return;}
    const rows=dirtyRows(node);
    if(!rows.length){toast('没有修改过的提示词');return;}
    if(rows.some(r=>!String(r.prompt||'').trim())){toast('提示词不能为空');return;}
    const shared=node.type==='pack-board'?'\n\n故事板和分镜节点共用页面里的分镜提示词（prompt_zh），保存后分镜节点可点「重新载入」同步。':'';
    if(!confirm(`把 ${rows.length} 条修改过的中文提示词（${rows.map(r=>r.id).join('、')}）写回制作包 HTML，覆盖原文件？\n\n原文件会先备份到画布数据目录。${shared}`))return;
    try{
        const d=await api('save-prompts',{pack_id:node.pack.pack_id,kind:node.type==='pack-assets'?'assets':'shots',updates:Object.fromEntries(rows.map(r=>[r.packId||r.id,r.prompt]))});
        rows.forEach(r=>{r.savedPrompt=r.prompt;});
        toast(d.message||'已保存');
    }catch(e){toast('保存失败：'+(e.message||e));}
    render();scheduleSave();
}
/* 点任意一个制作包节点的「重新载入」：同一个制作包关联的资产 / 故事板 / 分镜节点全部一起重新载入（用户要求，三个页面同时同步）。
   顺序：资产 → 故事板 → 分镜（故事板、分镜的资产引用要先有资产）。整次只记一次撤销。 */
const PACK_RELOAD_ORDER={'pack-assets':0,'pack-board':1,'pack-shots':2};
async function reloadPack(clicked){
    if(!packLinked(clicked)){toast('这个节点还没有关联制作包文件夹');return;}
    const pid=clicked.pack.pack_id;
    const targets=nodes.filter(n=>n.type in PACK_RELOAD_ORDER&&packLinked(n)&&n.pack.pack_id===pid)
        .sort((a,b)=>PACK_RELOAD_ORDER[a.type]-PACK_RELOAD_ORDER[b.type]);
    if(targets.some(n=>reloading.has(n.id)))return;
    const dirty=targets.flatMap(n=>dirtyRows(n));
    if(dirty.length&&!confirm(`有 ${dirty.length} 条提示词还没保存到 HTML（${dirty.map(r=>r.id).join('、')}）。重新载入会用页面里的内容覆盖它们，继续吗？`))return;
    targets.forEach(n=>reloading.add(n.id));render();
    const lines=[];let undoPushed=false;
    try{
        for(const node of targets){
            if(!nodes.includes(node))continue;
            const label=node.type==='pack-assets'?'资产':node.type==='pack-board'?'故事板':'分镜';
            try{
                // 连续剧的分集组各自读自己的页面，共用资产节点读资产清单（node.pack.page 记着导入时用的页面）。
                const d=await api('reload',{pack_id:node.pack.pack_id,page:node.pack.page||'',kind:node.type==='pack-assets'?'assets':'shots'});
                const page=(d.files||[]).find(f=>f.path===d.html);
                if(!page)throw new Error('没有找到制作包页面');
                const project=parseProject(await (await fetch(page.url,{cache:'no-store'})).text());
                if(!project)throw new Error('页面里没有制作包数据（dh-project-data）');
                const ctx=packFileHelpers(d.files,d.html);
                if(!undoPushed){pushUndo();undoPushed=true;}
                const r=node.type==='pack-assets'?await reloadAssets(node,project,ctx):node.type==='pack-board'?reloadBoard(node,project):await reloadShots(node,project,ctx);
                node.pack={...node.pack,name:d.name||node.pack.name,folder:d.folder||node.pack.folder};
                node.allDone=false;
                const pageName=String(d.html||'').split('/').pop();
                lines.push(`${label}（${pageName}）：更新 ${r.updated} 条${r.added?`，新增 ${r.added} 条`:''}${r.removed?.length?`，删除 ${r.removed.join('、')}`:''}${Array.isArray(r.kept)?(r.kept.length?`，${r.kept.join('、')} 正在生成、暂未删除（生成完再点一次重新载入）`:''):(r.kept?`，页面里没有的 ${r.kept} 条已保留`:'')}${r.skipped?.length?`，找不到参考图文件、未添加：${r.skipped.join('、')}`:''}`);
            }catch(e){lines.push(`${label}：重新载入失败：${e.message||e}`);}
        }
        toast(`已重新载入制作包「${clicked.pack.name||''}」：${lines.join('；')}${lines.some(l=>l.includes('删除'))?'。删除的可以撤销':''}`);
    }finally{targets.forEach(n=>reloading.delete(n.id));render();scheduleSave();}
}
const packStr=v=>typeof v==='string'?v.trim():'';
async function reloadAssets(node,project,ctx){
    const assets=(project.assets||[]).filter(a=>a&&typeof a==='object');
    const drama=isDramaProject(project);
    const ratio=packStr(project.aspect_ratio)||node.batch?.ratio||'16:9';
    let updated=0,added=0;const seen=new Set(),skipped=[];
    for(const a of assets){
        const id=packStr(a.id);if(!id)continue;
        seen.add(id);
        const row=rowById(node,id);
        if(!row){
            // 新增的用户参考图在文件夹里找不到时只跳过这一条，不影响其余内容的载入。
            try{const fresh=await assetRowFromPack(node,a,ctx,{drama,ratio});if(fresh){node.rows.push(fresh);added++;}}
            catch(_){skipped.push(id);}
            continue;
        }
        const before=JSON.stringify([row.name,row.use,row.prompt,row.referenceIds]);
        row.name=packStr(a.name)||packStr(a.asset_id)||row.name;
        row.use=packStr(a.use);
        if(row.kind!=='locked'){
            const prompt=packStr(a.prompt_zh)||packStr(a.prompt)||packStr(a.prompt_en);
            row.prompt=prompt;row.savedPrompt=prompt;row.fromPack=true;
            if(Array.isArray(a.reference_ids))row.referenceIds=a.reference_ids.map(packStr).filter(Boolean);
            const c=childOf(row);if(c&&!isH3Child(c)){c.promptDraftText=prompt;c.promptDraftHtml=escapeHtml(prompt);}
        }
        let gotImage=false;
        const file=packStr(a.file);
        if(file&&!file.startsWith('data:')){
            // 页面写的 file 能找到、但和上次从制作包带进来的不是同一个文件（例如图片挪了位置）：换成新文件。
            // 以 row.packFile 判断，同一个文件不会每次重新载入都上传；用户手动选过的定稿（pinned）除设定图外不覆盖。
            const f=ctx.find(file,true),c=childOf(row);
            // 路径相同也要比指纹：文件名不变、图换了，同样重新上传换上（老画布没记指纹的，第一次重新载入会重传一次）。
            if(f&&c&&(row.packFile!==f.path||row.packStamp!==packStamp(f))&&(!row.pinned||row.kind==='locked'||!row.chosenUrl)){
                try{
                    const img=await ctx.uploadImage(f);
                    c.mediaHistory=mediaHistory(c);
                    c.images=[{...img,name:id,kind:'image'}];
                    row.chosenUrl=img.url;row.savedUrl=img.url;row.packFile=f.path;row.packStamp=packStamp(f);gotImage=true;
                }catch(_){skipped.push(id);}
            }
        }
        if(gotImage||JSON.stringify([row.name,row.use,row.prompt,row.referenceIds])!==before)updated++;
    }
    // 资产也和页面完全同步：页面里没有的资产（含手动上传的参考图）连同生成框一起删除。
    return {updated,added,skipped,...syncPackRows(node,assets.map(a=>packStr(a.id)).filter(Boolean),seen)};
}
async function reloadShots(node,project,ctx){
    const shots=(project.shots||[]).filter(x=>x&&typeof x==='object');
    const drama=isDramaProject(project);
    const catalog=new Map((project.audio_references||[]).filter(a=>a&&a.id).map(a=>[String(a.id),a]));
    let updated=0,added=0;const seen=new Set();
    for(const sh of shots){
        const id=packStr(sh.id);if(!id)continue;
        seen.add(id);
        const row=rowById(node,id);
        if(!row){const fresh=await shotRowFromPack(sh,project,ctx,{drama,catalog});if(fresh){node.rows.push(fresh);added++;try{await attachPackVideo(node,fresh,sh,ctx);}catch(_){}}continue;}
        const before=JSON.stringify([row.title,row.seconds,row.speech,row.prompt,row.boardPrompt,row.refs,row.transition,row.contextFrames,row.gridCount]);
        const prompt=packStr(sh.prompt_zh)||packStr(sh.prompt)||packStr(sh.prompt_en);
        row.boardPrompt=packStr(sh.nl_prompt_zh)||packStr(sh.nl)||packStr(sh.board_prompt_zh)||row.boardPrompt||'';
        const frames=normFrames(sh.continuation_frames??project.continuation_frames);
        row.title=packStr(sh.title);
        row.seconds=Number(sh.seconds)||row.seconds||5;
        row.speech=packStr(sh.speech)||(drama?packStr(sh.sound_prompt):'');
        row.prompt=prompt;row.savedPrompt=prompt;row.fromPack=true;
        // 资产引用和来自制作包的音频 / 视频参考都按页面重建（以前文件类参考原样保留，页面后来加的歌曲片段等不会补进来）；
        // 用户手动上传的保留。老版本导入的制作包参考没有 packFile 标记，按文件名认出来，不会重复也不会丢。
        const assetRefs=(Array.isArray(sh.references)?sh.references:[]).map(x=>({type:'asset',id:packStr(x)})).filter(r=>r.id);
        const fileRefs=await packShotFileRefs(sh,ctx,{drama,catalog},row.refs||[]);
        const packNames=new Set(fileRefs.map(r=>r.name));
        const userRefs=(row.refs||[]).filter(r=>r.type!=='asset'&&!r.packFile&&!packNames.has(r.name));
        row.refs=[...assetRefs,...fileRefs,...userRefs];
        row.transition=frames==='0+0'?'cut':normTransition(sh.transition??project.transition);
        row.contextFrames=frames==='0+0'?'':frames;
        if(layoutKey(sh.board_grid_count))row.gridCount=Number(sh.board_grid_count);
        let gotVideo=false;try{gotVideo=await attachPackVideo(node,row,sh,ctx);}catch(_){}
        if(gotVideo||JSON.stringify([row.title,row.seconds,row.speech,row.prompt,row.boardPrompt,row.refs,row.transition,row.contextFrames,row.gridCount])!==before)updated++;
    }
    return {updated,added,...syncPackRows(node,shots.map(x=>packStr(x.id)).filter(Boolean),seen)};
}
/* 重新载入 = 和制作包页面完全同步（用户多次要求）：
   - 页面里没有的镜头 / 资产（删了、改了编号、拆分了）连同它的生成框一起删掉，不管是否生成过、是不是手动加的；
     正在生成 / 排队中的删不了，先保留并标 packMissing，等生成完再点一次重新载入就会删。
   - 剩下的行按页面顺序排，页面新增 / 拆分出的镜头插在页面里的位置。
   重新载入前已 pushUndo，误删可撤销。返回 {removed:[镜号], kept:[没能删的镜号]}。 */
function syncPackRows(node,pageIds,seen){
    const pos=new Map(pageIds.map((id,i)=>[id,i]));
    const removed=[],kept=[],gone=new Set();
    for(const r of node.rows||[]){
        if(seen.has(r.id)){delete r.packMissing;continue;}
        if(busy(r)||r.queued){r.packMissing=true;kept.push(r.id);continue;}
        [r.childId,...(r.oldChildIds||[])].filter(Boolean).forEach(id=>gone.add(id));
        removed.push(r.id);
    }
    if(gone.size)nodes=nodes.filter(n=>!gone.has(n.id));
    const drop=new Set(removed);
    const rows=(node.rows||[]).filter(r=>!drop.has(r.id));
    rows.forEach(r=>{if(r.referenceIds)r.referenceIds=r.referenceIds.filter(x=>!drop.has(x));});
    // 没能删的行排在原顺序里它后面第一条页面行之前；后面没有页面行就排到最后。
    const keyed=rows.map((r,i)=>{
        if(pos.has(r.id))return {r,k:pos.get(r.id),i};
        const next=rows.slice(i+1).find(x=>pos.has(x.id));
        return {r,k:next?pos.get(next.id)-0.5:pageIds.length,i};
    });
    keyed.sort((a,b)=>a.k-b.k||a.i-b.i);
    node.rows=keyed.map(x=>x.r);
    return {removed,kept};
}
function reloadBoard(node,project){
    const shots=(project.shots||[]).filter(x=>x&&typeof x==='object'&&packStr(x.id));
    const assetsNode=upstream(node,'pack-assets')[0];
    const assetIds=assetsNode?new Set((assetsNode.rows||[]).map(r=>r.id)):null;
    let updated=0,added=0;const seen=new Set();
    for(const sh of shots){
        const id=packStr(sh.id);
        const row=rowById(node,id);
        if(!row){
            // 页面里新增、并且标了宫格数的镜头才建故事板条目（和导入时一致）。
            if(sh.board_grid_count===undefined||sh.board_grid_count===null)continue;
            const fresh=boardRowFromShot(sh,assetIds,node.cellRatio);if(!fresh)continue;
            fresh.fromPack=true;fresh.savedPrompt=fresh.prompt;
            const c=makeImageChild(node,fresh);fresh.childId=c.id;node.rows.push(fresh);
            seen.add(id);added++;continue;
        }
        seen.add(id);
        const next=boardRowFromShot(sh,assetIds,node.cellRatio);if(!next)continue;
        const before=JSON.stringify([row.title,row.prompt,row.grid,row.referenceIds,row.nl,row.camera,row.scene,row.action,row.continuity]);
        row.title=next.title;row.prompt=next.prompt;row.savedPrompt=next.prompt;row.fromPack=true;
        row.nl=next.nl;row.camera=next.camera;row.scene=next.scene;row.action=next.action;row.continuity=next.continuity;
        if(layoutKey(sh.board_grid_count,node.cellRatio))row.grid=next.grid;
        if(Array.isArray(sh.references))row.referenceIds=next.referenceIds;
        if(JSON.stringify([row.title,row.prompt,row.grid,row.referenceIds,row.nl,row.camera,row.scene,row.action,row.continuity])!==before)updated++;
    }
    return {updated,added,...syncPackRows(node,shots.map(x=>packStr(x.id)),seen)};
}
async function linkFolder(node){
    try{
        const pick=await api('pick-folder',{});
        if(!pick.path)return;
        const d=await api('local-import',{path:pick.path,register_only:true});
        node.pack={...(node.pack||{}),pack_id:d.pack_id,name:d.name,folder:d.folder,title:node.pack?.title||d.title||d.name};
        workRows(node).forEach(r=>{r.savedUrl='';});
        toast('已关联制作包文件夹：'+d.folder);
        render();scheduleSave();
    }catch(e){toast(e.message||String(e));}
}
function preview(url,kind){
    // 找到这张图所在的生成框，带上它的生成参数一起显示。
    if(window.FeihouMediaViewer){
        let item=null,owner=null;
        for(const n of nodes){for(const m of [...(n.images||[]),...(n.mediaHistory||[]),...(n.uploadedMedia||[])]){if(m&&m.url===url){item=m;owner=n;break;}}if(item)break;}
        let params=null;try{params=genParamsOfItem(item)||genParamsFromNode(owner);}catch(_){}
        // 上传的、或从制作包带进来的视频没有生成记录：用它所在镜头的信息补上（镜号、标题、时长、来源、提示词）。
        let name=item?.name||'';
        const row=owner&&(()=>{for(const n of nodes){for(const r of n.rows||[]){if(r.childId===owner.id)return r;}}return null;})();
        if(row&&item?.uploaded){
            const src=item.packFile?`制作包 ${String(item.packFile).replace(/^[^/]+\//,'')}`:'上传的视频';
            name=`${row.id}${row.title?' '+row.title:''} · ${src}`;
            if(!params)params={v:1,kind:'video',prompt:String(row.prompt||''),settings:{apiKind:'video',videoDuration:row.seconds||''}};
        }else if(row&&!name)name=`${row.id}${row.title?' '+row.title:''}`;
        window.FeihouMediaViewer.open({url,kind:kind==='video'?'video':'image',name,params});
        return;
    }
    document.querySelector('.pk-lightbox')?.remove();
    const box=document.createElement('div');box.className='pk-lightbox';
    box.innerHTML=kind==='video'?`<video src="${esc(url)}" controls autoplay></video>`:`<img src="${esc(url)}" alt="">`;
    box.addEventListener('click',e=>{if(e.target===box)box.remove();});
    box.addEventListener('keydown',e=>{if(e.key==='Escape')box.remove();});
    document.body.append(box);
}

/* ================= row editing ================= */
function renameRow(node,row,value){
    const id=String(value||'').trim();
    if(!id||id===row.id)return;
    if(!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(id)){toast('编号只能用字母、数字、- 和 _，例如 P3');return;}
    if(rowById(node,id)){toast('编号 '+id+' 已经存在');return;}
    const old=row.id;
    if(row.fromPack&&!row.packId)row.packId=old;
    row.id=id;row.savedUrl='';
    if(node.type==='pack-assets'){
        (node.rows||[]).forEach(r=>{r.referenceIds=(r.referenceIds||[]).map(x=>x===old?id:x);});
        for(const sn of downstream(node,'pack-shots'))(sn.rows||[]).forEach(r=>(r.refs||[]).forEach(f=>{if(f.type==='asset'&&f.id===old)f.id=id;}));
    }
}
function deleteRow(node,row){
    if(busy(row)){toast('正在生成，完成后再删除');return;}
    const users=node.type==='pack-assets'?(node.rows||[]).filter(r=>(r.referenceIds||[]).includes(row.id)).map(r=>r.id):[];
    if(!confirm(`删除「${row.id}」？${users.length?`\n${users.join('、')} 引用了它，引用会一并去掉。`:''}${mediaHistory(childOf(row)).length?'\n它已生成的结果也会从节点里移除。':''}`))return;
    pushUndo();
    const ids=new Set([row.childId,...(row.oldChildIds||[])].filter(Boolean));
    nodes=nodes.filter(n=>!ids.has(n.id));
    node.rows=(node.rows||[]).filter(r=>r!==row);
    (node.rows||[]).forEach(r=>{if(r.referenceIds)r.referenceIds=r.referenceIds.filter(x=>x!==row.id);});
    render();scheduleSave();
}
// 分镜「上传视频」：用已经做好的视频当这个镜头的结果（和资产的「上传图片」一样），自动选为定稿；
// 连着制作包时照常写进制作包。H3 接续上一镜、合并成片都直接用它。
async function uploadShotVideo(node,row){
    if(busy(row)||row.queued){toast('请先取消生成再上传视频');return;}
    const files=await pickFiles('video/*');
    if(!files.length)return;
    try{
        const [u]=await uploadFiles(files);
        if(!u?.url)throw new Error('上传没有返回视频');
        if(!nodes.includes(node)||!(node.rows||[]).includes(row))return;
        if(busy(row)||row.queued)throw new Error('这个镜头已经开始生成，请取消后再上传');
        pushUndo();
        // 还没生成过的镜头没有子节点：按当前选的视频模型先建一个（和生成时一样）。
        const c=childOf(row)||shotChild(node,row,shotEffective(node,row).engine);
        if(!c)throw new Error('这个镜头的生成框已丢失');
        c.uploadedMedia=[{...u,name:files[0].name||row.id,kind:'video',uploaded:true},...(c.uploadedMedia||[]).filter(m=>m.url!==u.url)];
        row.chosenUrl=u.url;
        row.pinned=true;
        row.skip=false;
        row.savedUrl=packLinked(node)?'':u.url;
        row.error='';row.saveError='';row.saveWarning='';
        render();scheduleSave();
        toast('已用上传的视频作为这个镜头的结果');
    }catch(err){toast(err.message||String(err));}
}
async function uploadAssetImage(node,row){
    if(busy(row)||row.queued){toast('请先取消生成再上传图片');return;}
    const files=await pickFiles('image/*');
    if(!files.length)return;
    try{
        const [u]=await uploadFiles(files);
        if(!u?.url)throw new Error('上传没有返回图片');
        if(!nodes.includes(node)||!(node.rows||[]).includes(row))return;
        if(busy(row)||row.queued)throw new Error('这条资产已经开始生成，请取消后再上传');
        const c=childOf(row);
        if(!c)throw new Error('这条资产的生成框已丢失');
        pushUndo();
        c.mediaHistory=mediaHistory(c);
        c.images=[{...u,name:row.id,kind:'image'}];
        row.chosenUrl=u.url;
        row.pinned=true;
        row.savedUrl=packLinked(node)&&row.kind!=='locked'?'':u.url;
        row.error='';row.saveError='';row.saveWarning='';
        render();scheduleSave();
    }catch(err){toast(err.message||String(err));}
}
function moveRow(node,row,dir){
    const i=node.rows.indexOf(row),j=i+dir;
    if(j<0||j>=node.rows.length)return;
    node.rows.splice(i,1);node.rows.splice(j,0,row);render();scheduleSave();
}
async function addRow(node,kind){
    if(node.type==='pack-assets'){
        if(kind==='image'){
            const files=await pickFiles('image/*',true);if(!files.length)return;
            let ups;try{ups=await uploadFiles(files);}catch(e){toast(e.message);return;}
            pushUndo();
            ups.forEach((f,i)=>{const id=nextId(node,'P');const row={id,name:(files[i].name||'参考图').replace(/\.[^.]+$/,''),kind:'locked',referenceIds:[],prompt:'',savedPrompt:'',override:null};
                const c=makeImageChild(node,row,{images:[{...f,name:id}]});row.childId=c.id;row.chosenUrl=f.url;row.savedUrl=f.url;node.rows.push(row);});
        }else{
            pushUndo();
            const id=nextId(node,'P');const row={id,name:'新资产',kind:'generated',referenceIds:[],prompt:'',savedPrompt:'',override:null};
            const c=makeImageChild(node,row);row.childId=c.id;node.rows.push(row);
        }
    }else{
        pushUndo();
        const id=nextId(node,'S');const row={id,title:'',seconds:5,refs:[],prompt:'',savedPrompt:'',override:null,kind:'shot'};
        node.rows.push(row);
    }
    node.allDone=false;render();scheduleSave();
    later(()=>{const list=document.querySelector(`.pk[data-pack="${CSS.escape(node.id)}"] .pk-list`);if(list){list.scrollTop=list.scrollHeight;listScroll.set(node.id,list.scrollTop);}});
}

/* ================= events ================= */
function bind(el,node){
    const root=el.querySelector('.pk');
    // The panel fills the whole node box (no empty frame around it).
    const body=el.querySelector('.node-body');if(body)Object.assign(body.style,{height:'100%',display:'flex',overflow:'visible'});
    el.querySelector('.node-hint')?.remove();
    scheduleFit(el,node);
    try{window.lucide?.createIcons?.({root:el});}catch(_){/* icon library is optional */}
    // 图片陆续加载完时合并成每帧最多量一次高度（几十张图各自触发一次整页排版会很卡）。
    el.querySelectorAll('img,video').forEach(m=>m.addEventListener(m.tagName==='IMG'?'load':'loadedmetadata',()=>{if(fitMode(node)!=='manual')scheduleFit(el,node);},{once:true}));
    if(!root)return;
    // Only controls keep the mouse; every empty area of the node (title bar, gaps, row backgrounds) drags the node as usual.
    root.addEventListener('mousedown',e=>{
        const t=e.target;
        if(t.closest('textarea,select,button,input,video,img,label,a,.pk-cand,[data-pk-view],.pk-board-preview')){e.stopPropagation();return;}
        // A press on a list's own scrollbar scrolls it instead of dragging the node.
        if(t.classList?.contains('pk-list')){const r=t.getBoundingClientRect(),k=r.width/(t.offsetWidth||1);if(e.clientX>r.left+t.clientWidth*k)e.stopPropagation();}
    });
    root.addEventListener('dblclick',e=>e.stopPropagation());
    // 滚轮：鼠标在能滚动的列表 / 文本框里时滚动它（不缩放画布）；在标题栏、参数区等不能滚动的地方照常缩放画布。
    // 按住 Ctrl 滚动始终缩放画布。
    root.addEventListener('wheel',e=>{
        if(e.ctrlKey)return;
        if(e.altKey){e.stopPropagation();return;}
        const vertical=Math.abs(e.deltaY)>=Math.abs(e.deltaX);
        for(let el=e.target;el&&el.nodeType===1;el=el.parentElement){
            const cs=getComputedStyle(el),ov=vertical?cs.overflowY:cs.overflowX;
            const can=vertical?el.scrollHeight>el.clientHeight+1:el.scrollWidth>el.clientWidth+1;
            if(can&&(ov==='auto'||ov==='scroll'||el.tagName==='TEXTAREA')){e.stopPropagation();return;}
            if(el===root)break;
        }
    },{passive:true});
    const list=root.querySelector('.pk-list');
    if(list){
        // 节点重绘（例如切换模型）后图片要重新加载，刚放进页面时卡片还很矮，滚动位置会被压低、画面跳回上面；
        // 被压低的位置又会经滚动事件存下来。这里在图片陆续加载的这段时间里持续把位置补回去，
        // 补回期间不记录滚动位置；用户自己滚动 / 点击就立即停止，交给用户。
        const want=listScroll.get(node.id)||0;
        list.scrollTop=want;
        let restoring=want>0&&list.scrollTop<want-1;
        if(restoring){
            const stop=()=>{restoring=false;};
            ['wheel','pointerdown','keydown','touchstart'].forEach(ev=>list.addEventListener(ev,stop,{passive:true,once:true}));
            const until=performance.now()+8000;   // 刚打开项目时图片加载慢，多等一会儿
            const tick=()=>{
                if(!restoring||!list.isConnected)return;
                list.scrollTop=want;
                if(list.scrollTop>=want-1||performance.now()>until){restoring=false;listScroll.set(node.id,list.scrollTop);return;}
                setTimeout(tick,40);   // 不用 requestAnimationFrame：页面在后台时它会暂停
            };
            setTimeout(tick,0);
        }
        list.addEventListener('scroll',()=>{if(!restoring)listScroll.set(node.id,list.scrollTop);},{passive:true});
    }
    root.addEventListener('click',e=>{
        const t=e.target;
        // 故事板提示词折叠区是节点内部的交互控件，点击展开/收起或选中文本不能启动画布节点拖动。
        // 预览区普通点击（如展开/收起、选中文本）不启动画布拖动；但允许复制按钮继续进入下方 data-pk 动作分发。
        if(t.closest('.pk-board-preview')&&!t.closest('.pk-board-preview [data-pk]'))return e.stopPropagation();
        if(t.closest('textarea,select,input'))return e.stopPropagation();
        const view=t.closest('[data-pk-view]');
        if(view){e.stopPropagation();preview(view.dataset.pkView,view.dataset.kind);return;}
        const rowEl=t.closest('[data-row]'),row=rowEl?rowById(node,rowEl.dataset.row):null;
        const pick=t.closest('[data-pk-pick]');
        if(pick&&row){e.stopPropagation();row.chosenUrl=pick.dataset.pkPick;row.pinned=true;row.saveError='';render();scheduleSave();return;}
        const res=t.closest('[data-pk-result]');
        if(res){e.stopPropagation();const i=Number(res.dataset.pkResult);const r=node.results.splice(i,1)[0];node.results.unshift(r);render();scheduleSave();return;}
        const btn=t.closest('[data-pk]');
        if(!btn)return;
        e.stopPropagation();e.preventDefault();
        const act=btn.dataset.pk;
        const clipKey=t.closest('[data-clip]')?.dataset.clip;
        switch(act){
            case 'run-all':{
                if(!pickMode.has(node.id)){runAll(node);break;}
                // 批量选择状态：只运行勾选的镜头
                if(!pickCount(node)){toast('请先勾选要运行的条目；不想选了就点「取消」');break;}
                runPicked(node);break;}
            case 'pick-mode':pickMode.add(node.id);pickedOf(node).clear();render();break;
            case 'pick-all':{const s=pickedOf(node);workRows(node).forEach(r=>s.add(r.id));render();break;}
            case 'pick-invert':{const s=pickedOf(node);workRows(node).forEach(r=>s.has(r.id)?s.delete(r.id):s.add(r.id));render();break;}
            case 'pick-exit':pickMode.delete(node.id);pickedOf(node).clear();render();break;
            case 'run-picked':runPicked(node);break;
            case 'run-picked-legacy':{
                break;}
            case 'stop':{
                // 立即撤下所有还没开始的排队项目（以前要等正在生成的全部跑完才清掉，看起来像没反应）；
                // 已经在生成的继续完成，要停就点它自己的「取消」。
                const s=runs.get(node.id);if(!s)break;
                s.stop=true;
                const n=s.waiting.size;
                s.waiting.forEach(r=>{r.queued=false;liveQueued.delete(r);});s.waiting.clear();
                const left=workRows(node).filter(r=>busy(r)).length;
                render();scheduleSave();
                toast(n?`已取消 ${n} 条排队${left?`；正在生成的 ${left} 条会继续完成，要停可点它们各自的「取消」`:''}`:(left?`没有排队中的项目；正在生成的 ${left} 条可点各自的「取消」`:'已停止'));
                break;}
            case 'save-prompts':savePrompts(node);break;
            case 'reload-pack':reloadPack(node);break;
            case 'link':linkFolder(node);break;
            case 'fit':node.fit=fitMode(node)==='expanded'?'collapsed':'expanded';delete node._fitH;render();break;
            case 'follow-all':pushUndo();(node.rows||[]).forEach(r=>{r.override=null;});render();scheduleSave();break;
            case 'copy-board-prompt':if(row){try{const e=boardEffective(node,row),built=composeBoardPrompt(node,row,boardRefs(node,row).refs,e.style);const ta=document.createElement('textarea');ta.value=built.prompt;ta.setAttribute('readonly','');ta.style.position='fixed';ta.style.left='0';ta.style.top='0';ta.style.width='2px';ta.style.height='2px';ta.style.opacity='0.01';document.body.appendChild(ta);ta.focus();ta.select();ta.setSelectionRange(0,ta.value.length);let copied=false;try{copied=document.execCommand('copy');}catch(_){}ta.remove();if(copied){toast('已复制最终拼接提示词');}else if(navigator.clipboard?.writeText){navigator.clipboard.writeText(built.prompt).then(()=>toast('已复制最终拼接提示词')).catch(()=>toast('复制失败：浏览器未授予剪贴板权限，请手动选中下方提示词复制'));}else{toast('复制失败：浏览器不允许脚本访问剪贴板，请手动选中下方提示词复制');}}catch(err){toast(err.message||String(err));}}else{toast('未找到当前镜头，无法复制');}break;
            case 'run':if(row)runOne(node,row);break;
            case 'cancel-queued':if(row)cancelQueuedRow(node,row);break;
            case 'cancel':if(row){const c=childOf(row);if(c)cancelSmartNodeWaiting(c);if(!busy(row)){row.queued=false;row.error='';}render();}break;
            case 'add-row':addRow(node,'prompt');break;
            case 'add-image':addRow(node,'image');break;
            case 'del-row':if(row)deleteRow(node,row);break;
            case 'up':if(row)moveRow(node,row,-1);break;
            case 'down':if(row)moveRow(node,row,1);break;
            case 'replace-image':if(row)uploadAssetImage(node,row);break;
            case 'voice-upload':if(row)(async()=>{const files=await pickFiles('audio/*');if(!files.length)return;try{const [u]=await uploadFiles(files);if(!u?.url)throw new Error('音色参考音频上传失败');pushUndo();row.voiceAudio={...u,name:files[0].name||u.name||'角色音频',kind:'audio',voiceMode:row.voiceAudio?.voiceMode==='fully_copy'?'fully_copy':'reference'};render();scheduleSave();toast(`已绑定 ${row.name||row.id} 的角色音色`);}catch(err){toast(err.message||String(err));}})();break;
            case 'voice-clear':if(row){pushUndo();delete row.voiceAudio;render();scheduleSave();toast('已解除角色音色绑定');}break;
            case 'replace-video':if(row)uploadShotVideo(node,row);break;
            case 'del-cand':if(row)removeCandidate(node,row,btn.dataset.url);break;
            case 'skip':if(row){
                row.skip=!row.skip;
                if(row.skip&&row.queued)runs.get(node.id)?.waiting.delete(row),row.queued=false,liveQueued.delete(row);
                render();scheduleSave();toast(row.skip?`已跳过 ${row.id}：一键运行不会生成它`:`已取消跳过 ${row.id}`);
            }break;
            case 'del-ref':if(row){row.refs.splice(Number(btn.dataset.i),1);render();scheduleSave();}break;
            case 'add-ref-file':if(row)(async()=>{const f=await pickFiles('image/*,audio/*,video/*',true);if(!f.length)return;try{const ups=await uploadFiles(f);ups.forEach((u,i)=>row.refs.push({type:'file',url:u.url,name:f[i].name,kind:u.kind}));render();scheduleSave();}catch(err){toast(err.message);}})();break;
            case 'add-board':createBoardForShots(node).catch(err=>toast(err.message||String(err)));break;
            case 'sync-board':syncBoardFromShots(node);break;
            case 'h3-settings':{const t=ensureH3Template(node,node.batch?.engine);openRemixEasyH3Settings(t.id,{packNode:node});break;}
            case 'merge':runMerge(node);break;
            case 'ff-install':ffInstall();break;
            case 'ff-recheck':ff.checked=false;ffRefresh();break;
            case 'music':(async()=>{const f=await pickFiles('audio/*');if(!f.length)return;try{const [u]=await uploadFiles(f);node.options={...(node.options||{}),music:{url:u.url,name:f[0].name}};render();scheduleSave();}catch(err){toast(err.message);}})();break;
            case 'music-clear':node.options={...(node.options||{})};delete node.options.music;render();scheduleSave();break;
            case 'clip-up':case 'clip-down':if(clipKey){const keys=mergeClips(node).map(c=>c.key);const i=keys.indexOf(clipKey),j=i+(act==='clip-up'?-1:1);if(j>=0&&j<keys.length){[keys[i],keys[j]]=[keys[j],keys[i]];node.order=keys;render();scheduleSave();}}break;
        }
    });
    root.addEventListener('change',e=>{
        const t=e.target;e.stopPropagation();
        const rowEl=t.closest('[data-row]'),row=rowEl?rowById(node,rowEl.dataset.row):null;
        if(t.dataset.pkBatch){
            const k=t.dataset.pkBatch;
            if(k==='concurrency')node.concurrency=Number(t.value)||1;
            else if(k==='format'){node.format=t.value;const opts=engineOptions(node);if(!findModel(opts,node.batch?.engine))node.batch={...(node.batch||{}),engine:opts[0]?.key||''};}
            else node.batch={...(node.batch||{}),[k]:t.value};
            render();scheduleSave();return;
        }
        if(t.dataset.pkBatchBool){node.batch={...(node.batch||{}),[t.dataset.pkBatchBool]:t.checked};render();scheduleSave();return;}
        if(t.dataset.pkRowBool&&row){row.override={...(row.override||{}),[t.dataset.pkRowBool]:t.checked};render();scheduleSave();return;}
        if(t.dataset.pkBatchNum){
            const h={turbo:true,steps:9,firstSteps:4,...(node.h3?.turbo?node.h3:{})},k=t.dataset.pkBatchNum,v=Number(t.value);
            if(k==='steps')h.steps=Math.max(2,Math.min(200,v||9));else h[k]=Math.max(1,Math.min(199,v||4));
            h.firstSteps=Math.max(1,Math.min(h.steps-1,h.firstSteps));
            node.h3=h;render();scheduleSave();return;
        }
        if(t.matches('[data-pk-pick-row]')&&row){const s=pickedOf(node);t.checked?s.add(row.id):s.delete(row.id);render();return;}
        if(t.matches('[data-pk-skip]')&&row){
            row.skip=t.checked;
            if(row.skip&&row.queued){runs.get(node.id)?.waiting.delete(row);row.queued=false;liveQueued.delete(row);}
            render();scheduleSave();toast(row.skip?`已跳过 ${row.id}：一键运行不会生成它`:`已取消跳过 ${row.id}`);return;
        }
        if(t.dataset.pkOpt){node.options={...(node.options||{}),[t.dataset.pkOpt]:t.value};render();scheduleSave();return;}
        if(t.dataset.pkOptNum){node.options={...(node.options||{}),[t.dataset.pkOptNum]:Number(t.value)};scheduleSave();return;}
        if(t.matches('[data-pk-clip-on]')){const k=t.closest('[data-clip]').dataset.clip;const ex=new Set(node.excluded||[]);t.checked?ex.delete(k):ex.add(k);node.excluded=[...ex];render();scheduleSave();return;}
        if(t.matches('[data-pk-add-asset]')&&row){if(t.value){row.refs=[...(row.refs||[]),{type:'asset',id:t.value}];render();scheduleSave();}return;}
        if(t.dataset.pkRow&&row){
            const o={...(row.override||{})};
            if(t.value!=='')o[t.dataset.pkRow]=t.dataset.pkRow==='useBoard'?t.value==='on':t.value;else delete o[t.dataset.pkRow];
            if(t.dataset.pkRow==='apiRes'&&t.value===''&&t.selectedIndex>0)o.apiRes='';
            row.override=Object.keys(o).length?o:null;render();scheduleSave();return;
        }
        if(t.dataset.pkField&&row){
            const f=t.dataset.pkField;
            if(f==='id'){renameRow(node,row,t.value);render();scheduleSave();return;}
            if(f==='voiceMode'&&row.voiceAudio){row.voiceAudio={...row.voiceAudio,voiceMode:t.value==='fully_copy'?'fully_copy':'reference'};render();scheduleSave();return;}
            if(f==='name'||f==='title'){row[f]=t.value;scheduleSave();return;}
            if(f==='seconds'){row.seconds=Math.max(0.5,Math.min(30,Number(t.value)||5));render();scheduleSave();return;}
            if(f==='refs'){row.referenceIds=[...new Set(t.value.split(/[\s,，、]+/).map(s=>s.trim()).filter(Boolean))].filter(x=>x!==row.id);
                const known=node.type==='pack-board'?boardAssetMap(node):null;
                const bad=row.referenceIds.filter(x=>known?!known.has(x):!rowById(node,x));if(bad.length)toast((known?'连进来的资产节点里没有：':'这些编号不在本节点：')+bad.join('、'));render();scheduleSave();return;}
            if(f==='grid'){const g=layoutKey(t.value,node.cellRatio);if(g){row.grid=g;render();scheduleSave();}return;}
        }
    });
    root.addEventListener('input',e=>{
        const t=e.target;
        if(!['prompt','title'].includes(t.dataset.pkField))return;
        const rowEl=t.closest('[data-row]'),row=rowById(node,rowEl?.dataset.row);
        if(!row)return;
        if(t.dataset.pkField==='prompt'){
            row.prompt=t.value;
            const c=childOf(row);if(c&&!isH3Child(c)){c.promptDraftText=t.value;c.promptDraftHtml=escapeHtml(t.value);}
            const d=rowEl.querySelector('.pk-dirty');if(d)d.hidden=!(row.fromPack&&packLinked(node)&&(row.prompt||'')!==(row.savedPrompt||''));
            const n=dirtyRows(node).length,save=root.querySelector('[data-pk="save-prompts"]');
            if(save){save.disabled=!n;save.textContent='保存提示词到 HTML'+(n?`（${n}）`:'');}
        }else row.title=t.value;
        const preview=rowEl.querySelector('[data-board-preview-content]');
        if(preview)preview.innerHTML=boardPreviewContent(node,row);
        scheduleSave();
    });
}
/* A native <select> closes as soon as its element is replaced, and the canvas rebuilds every node on
   each render (task polling, progress, autosave...). While a dropdown inside a pack node is open,
   hold the canvas render and run it once the dropdown closes. */
let openSelect=null,openUntil=0,holdTimer=0,heldRender=false;
function flushHeld(){clearTimeout(holdTimer);holdTimer=0;if(heldRender){heldRender=false;render();}}
function releaseSelect(){if(!openSelect)return;openSelect=null;setTimeout(flushHeld,0);}
function renderHold(){
    if(openSelect&&(!openSelect.isConnected||Date.now()>openUntil))openSelect=null;
    if(!openSelect)return false;
    heldRender=true;
    if(!holdTimer)holdTimer=setTimeout(()=>{holdTimer=0;openSelect=null;flushHeld();},Math.max(50,openUntil-Date.now()));
    return true;
}
document.addEventListener('mousedown',e=>{
    const sel=e.target?.closest?.('.pk select');
    if(sel&&sel!==openSelect){openSelect=sel;openUntil=Date.now()+12000;return;}
    releaseSelect();   // a second click on the same select closes it; a click elsewhere too
},true);
for(const ev of ['change','focusout'])document.addEventListener(ev,e=>{if(e.target===openSelect)releaseSelect();},true);
document.addEventListener('keydown',e=>{if(e.target===openSelect&&['Escape','Enter','Tab'].includes(e.key))releaseSelect();},true);
// 画布每次重绘都会重建制作包节点的 HTML。重建前把已经显示好的 <img> 收起来，重建后按 src 原样放回，
// 图片不用重新加载、解码，画面就不会「闪一下」。
function stashMedia(){
    const stash=new Map();
    document.querySelectorAll('.pk img[src]').forEach(img=>{if(!img.complete||!img.naturalWidth)return;const k='img:'+img.getAttribute('src');if(!stash.has(k))stash.set(k,[]);stash.get(k).push(img);});
    document.querySelectorAll('.pk video[src]').forEach(video=>{const k='video:'+video.getAttribute('src');if(!stash.has(k))stash.set(k,[]);stash.get(k).push(video);});
    return stash;
}
function reuseMedia(stash){
    if(!stash?.size)return;
    document.querySelectorAll('.pk img[src]').forEach(img=>{
        const old=stash.get('img:'+img.getAttribute('src'))?.shift();
        if(!old||old===img)return;
        old.className=img.className;
        for(const a of ['data-pk-view','data-kind','data-remix-anim','title','alt'])img.hasAttribute(a)?old.setAttribute(a,img.getAttribute(a)):old.removeAttribute(a);
        img.replaceWith(old);
    });
    document.querySelectorAll('.pk video[src]').forEach(video=>{
        const old=stash.get('video:'+video.getAttribute('src'))?.shift();
        if(!old||old===video)return;
        old.className=video.className;
        for(const a of ['aria-label','title','data-pk-view','data-kind'])video.hasAttribute(a)?old.setAttribute(a,video.getAttribute(a)):old.removeAttribute(a);
        video.replaceWith(old);
    });
}
function captureFocus(){
    const stash=stashMedia();
    const a=document.activeElement;
    if(!a?.matches?.('.pk [data-pk-field]'))return {stash};
    return {stash,pack:a.closest('[data-pack]')?.dataset.pack,row:a.closest('[data-row]')?.dataset.row,field:a.dataset.pkField,start:a.selectionStart,end:a.selectionEnd,top:a.scrollTop,value:a.value};
}
function restoreFocus(s){
    if(!s)return;
    reuseMedia(s.stash);
    if(!s.pack)return;
    const pk=[...document.querySelectorAll('.pk[data-pack]')].find(el=>el.dataset.pack===s.pack);
    const rowEl=pk&&[...pk.querySelectorAll('[data-row]')].find(el=>el.dataset.row===s.row);
    const el=rowEl?.querySelector(`[data-pk-field="${s.field}"]`);
    if(!el)return;
    if(s.field!=='prompt'&&el.value!==s.value)el.value=s.value;   // keep an uncommitted edit
    el.focus({preventScroll:true});
    try{el.setSelectionRange(s.start,s.end);}catch(_){}
    el.scrollTop=s.top;
}

/* ================= layout ================= */
const FIT_ROWS=8;
// 新建分镜节点的默认宽度：参数栏一行放得下全部选项和按钮（旧节点保持原宽度）。
const SHOTS_DEFAULT_W=1440;
function fitMode(node){return node.fit||(node.type==='pack-merge'?'expanded':'collapsed');}
/* Called after every render: size the node to its content unless the user resized it by hand. */
const fitPending=new Map();
function scheduleFit(el,node){
    if(fitPending.has(node.id)){fitPending.set(node.id,el);return;}
    fitPending.set(node.id,el);
    requestAnimationFrame(()=>{const e=fitPending.get(node.id);fitPending.delete(node.id);if(e?.isConnected)fitHeight(e,node);});
}
function fitHeight(el,node){
    if(node.h&&node._fitH&&Math.abs(node.h-node._fitH)>2&&node.fit!=='manual'){node.fit='manual';}
    const mode=fitMode(node);
    if(mode==='manual')return;
    let need=0;
    if(node.type==='pack-merge'){
        // Measure the natural height of everything (clip list and result), then restore.
        const box=el.querySelector('.pk-merge');if(!box)return;
        const prevH=el.style.height,prevF=box.style.flex;
        el.style.height='auto';box.style.flex='none';
        need=el.offsetHeight;
        el.style.height=prevH;box.style.flex=prevF;
    }else{
        const list=el.querySelector('.pk-list');if(!list)return;
        const rows=[...list.children].filter(c=>c.classList.contains('pk-row'));
        const cs=getComputedStyle(list);
        let inner;
        if(mode==='expanded'||rows.length<=FIT_ROWS)inner=list.scrollHeight;
        else{const last=rows[FIT_ROWS-1];inner=last.offsetTop+last.offsetHeight+parseFloat(cs.paddingBottom||0);}
        need=el.offsetHeight-list.clientHeight+inner;
    }
    need=Math.max(240,Math.round(need));
    if(Math.abs((Number(node.h)||0)-need)<=2){node._fitH=node.h;return;}
    node.h=need;node._fitH=need;
    el.style.height=need+'px';
    later(()=>{if(nodes.includes(node)){scheduleSave();if(typeof renderConnections==='function')render();}});
}
function layout(node){
    const n=Math.max(1,(node.rows||[]).length);
    const per=node.type==='pack-shots'?262:node.type==='pack-assets'||node.type==='pack-board'?214:0;
    const minW=node.type==='pack-merge'?860:960;
    const w=Math.max(minW,Math.round(Number(node.w)||(node.type==='pack-merge'?980:1220)));
    const auto=node.type==='pack-merge'?560:Math.min(1500,190+n*per);
    const h=Math.max(360,Math.round(Number(node.h)||auto));
    return {cols:1,rows:1,width:w,height:h,thumb:96,single:true};
}
// 排队状态只在本页的运行循环里有效：页面刷新/重开后，存档里残留的「排队中」没有循环在处理，显示时直接清掉。
const liveQueued=new WeakSet();
function clearStaleQueued(node){
    for(const r of node.rows||[])if(r&&r.queued&&!liveQueued.has(r))r.queued=false;
    // 旧版导入会把分镜的故事板提示词塞进资产节点（KF-镜号）。还没生成过的这类行自动清掉（渲染结束后再改，避免打断本次渲染）。
    if(node.type==='pack-assets'&&!kfCleaned.has(node)){
        kfCleaned.add(node);
        const stale=(node.rows||[]).filter(r=>r&&r.boardFor&&r.use==='故事板关键帧'&&!r.chosenUrl&&!busy(r)&&!mediaHistory(childOf(r)).length);
        if(stale.length)setTimeout(()=>{
            const set=new Set(stale),ids=new Set(stale.flatMap(r=>[r.childId,...(r.oldChildIds||[])]).filter(Boolean));
            node.rows=(node.rows||[]).filter(r=>!set.has(r));
            nodes=nodes.filter(n=>!ids.has(n.id));
            render();scheduleSave();
        },0);
    }
}
const kfCleaned=new WeakSet();
/* 记下本次渲染每一行的 HTML；画布重绘时据此只替换内容变了的行（见 smart-canvas.js 的 render）。 */
const rowParts=new WeakMap();
function rowsHtml(node,fn){
    const parts=(node.rows||[]).map(r=>({id:String(r.id),html:fn(r)}));
    rowParts.set(node,parts);
    return parts.map(x=>x.html).join('');
}
/* 只替换了几行时：量一次高度，新行里的图片加载完再量（和 bind 里一样）。 */
function afterPatch(el,node,rows){
    if(fitMode(node)==='manual')return;
    scheduleFit(el,node);
    rows.forEach(r=>r.querySelectorAll('img,video').forEach(m=>m.addEventListener(m.tagName==='IMG'?'load':'loadedmetadata',()=>{if(fitMode(node)!=='manual')scheduleFit(el,node);},{once:true})));
}
function bodyHtml(node){
    rowParts.delete(node);
    clearStaleQueued(node);
    try{
        if(node.type==='pack-assets')return assetsBody(node);
        if(node.type==='pack-shots')return shotsBody(node);
        if(node.type==='pack-board')return boardBody(node);
        return mergeBody(node);
    }catch(e){console.error(e);return `<div class="pk"><div class="pk-file err">节点显示出错：${esc(e.message)}</div></div>`;}
}
/* 复制制作包节点（复制粘贴 / 创建副本）：连同每一行的隐藏生成框一起复制并换新编号，副本和原节点互不影响。
   findChild 按编号找原来的生成框（粘贴时原节点可能已经删掉，就从剪贴板里找）。 */
function clonePack(node,dx,dy,findChild){
    const copy=JSON.parse(JSON.stringify(node));
    copy.id=uid(node.type==='pack-assets'?'pack':node.type==='pack-shots'?'shots':node.type==='pack-board'?'board':'merge');
    copy.x=(Number(node.x)||0)+dx;copy.y=(Number(node.y)||0)+dy;
    delete copy.merging;delete copy.mergeError;delete copy._fitH;
    const children=[];
    const cloneChild=id=>{
        const src=id&&findChild(id);if(!src)return '';
        const c=JSON.parse(JSON.stringify(src));
        c.id=uid(src.remixEasyH3||src.remixEasyH3Turbo?'remix-h3':'smart');
        Object.assign(c,{packOwner:copy.id,x:copy.x,y:copy.y,running:false,pending:0,queued:false,pendingTasks:[]});
        ['jimengPending','remixProgress','remixProgressMessage','remixPreviewUrl','remixProgressJobId','remixPreviewFrames','backgroundGeneration','runStartedAt','runAt'].forEach(k=>delete c[k]);
        children.push(c);return c.id;
    };
    (copy.rows||[]).forEach(r=>{
        const id=cloneChild(r.childId);if(id)r.childId=id;else delete r.childId;
        if(Array.isArray(r.oldChildIds))r.oldChildIds=r.oldChildIds.map(cloneChild).filter(Boolean);
        r.queued=false;delete r.error;
    });
    if(copy.h3TemplateId)copy.h3TemplateId=cloneChild(copy.h3TemplateId)||'';
    return {copy,children};
}
function childIds(node){
    if(!isPackNode(node))return [];
    const ids=[];(node.rows||[]).forEach(r=>{if(r.childId)ids.push(r.childId);(r.oldChildIds||[]).forEach(x=>ids.push(x));});
    if(node.h3TemplateId)ids.push(node.h3TemplateId);
    return ids;
}
function connectAllowed(from,to){
    if(!isPackNode(from)&&!isPackNode(to))return true;
    if(to?.type==='pack-shots')return from?.type==='pack-assets'||from?.type==='pack-board';
    if(to?.type==='pack-board')return from?.type==='pack-assets';
    if(to?.type==='pack-merge')return from?.type==='pack-shots';
    if(from?.type==='pack-assets'||from?.type==='pack-shots'||from?.type==='pack-merge'||from?.type==='pack-board'){toast('资产节点可以连到故事板或分镜节点，故事板节点连到分镜节点，分镜节点连到合并节点');return false;}
    if(to?.type==='pack-assets'){toast('资产节点不接收输入');return false;}
    return false;
}

/* ================= creation ================= */
function place(node,at){
    const r=layout(node);
    node.x=Math.round(at.x);node.y=Math.round(at.y);
    return r;
}
function newNode(type,extra={}){
    return {id:uid(type==='pack-assets'?'pack':type==='pack-shots'?'shots':type==='pack-board'?'board':'merge'),type,rows:[],created_at:Date.now(),...extra};
}
function defaultImageModel(){
    const list=imageModels();
    // GPT Image 2.6 低价版 is the default image model.
    return list.find(m=>m.rank===0)||list.find(m=>m.name==='feihou-image-g-v2.6-lowprice')||list.find(m=>m.name==='feihou-image-g-v2.5-lowprice')||list.find(m=>m.provider===settings.provider_id&&m.name===settings.model)||list[0]||null;
}
function defaultEngine(format){
    if(format==='h3')return H3;
    const v=videoModels();
    // Seedance 2.0 Mini 宽审核 is the default video model.
    return (v.find(m=>m.rank===0)||v.find(m=>m.name==='seedance-2.0-global-mini-t2v')||v[0])?.key||H3;
}
function createManual(type,at){
    const p=at||viewportCenter();
    if(type==='pack-board'){
        // 画布上有分镜节点（选中的优先）就直接按它的镜头建故事板并接好线；否则建一个空的，连到分镜节点后点「从分镜同步」。
        const sel=nodes.find(n=>n.id===selectedId&&n.type==='pack-shots');
        const shots=sel||nodes.filter(n=>n.type==='pack-shots'&&!upstream(n,'pack-board').length).slice(-1)[0];
        if(shots){createBoardForShots(shots).catch(e=>toast(e.message||String(e)));return null;}
        pushUndo();const m=defaultImageModel();
        const node=newNode(type,{customTitle:'故事板节点',title:'故事板',batch:{model:m?.key||'',style:'mono',resolution:'2k'},concurrency:3,cellRatio:'16:9'});
        const r=layout(node);node.x=Math.round(p.x-r.width/2);node.y=Math.round(p.y-120);nodes.push(node);
        selectedId=node.id;selectedIds=[];render();scheduleSave();
        toast('把故事板节点连到分镜节点后，点「从分镜同步」就会按镜头生成宫格图条目');
        return node;
    }
    pushUndo();
    let node;
    if(type==='pack-assets'){const m=defaultImageModel();node=newNode(type,{customTitle:'资产节点',title:'资产',batch:{model:m?.key||'',ratio:'16:9',resolution:'2k'},concurrency:3});}
    else if(type==='pack-shots')node=newNode(type,{customTitle:'分镜节点',title:'分镜',format:'any',w:SHOTS_DEFAULT_W,batch:{engine:defaultEngine('any'),ratio:'16:9',h3Res:'480P',apiRes:''},h3:{turbo:true,steps:9,firstSteps:4},concurrency:1});
    else node=newNode(type,{customTitle:'合并节点',title:'合并',options:{transition:'cut',audio:'keep',resolution:'first',fade:0.5,musicVolume:0.3}});
    const r=layout(node);node.x=Math.round(p.x-r.width/2);node.y=Math.round(p.y-120);
    nodes.push(node);
    if(type==='pack-assets')addRow(node,'prompt');
    else if(type==='pack-shots')addRow(node,'shot');
    selectedId=node.id;selectedIds=[];selectedImage={nodeId:'',index:-1};
    render();scheduleSave();
    return node;
}
function linkNodes(from,to){
    to.inputNodeIds=[...new Set([...(to.inputNodeIds||[]),from.id])];
    addConnection(from.id,to.id,'input');
}
function parseProject(html){
    const doc=new DOMParser().parseFromString(html,'text/html');
    const blocks=[doc.getElementById('dh-project-data'),...doc.querySelectorAll('script[type="application/json"]')].filter(Boolean);
    // 页面识别字段 <meta name="feihou-pack-page" content="assets|shotlist|prompts">（Skills 1.8 起），没有时按文件名判断。
    const role=String(doc.querySelector('meta[name="feihou-pack-page"]')?.getAttribute('content')||'').trim().toLowerCase();
    for(const el of blocks){try{const v=JSON.parse(el.textContent);if(v&&(Array.isArray(v.assets)||Array.isArray(v.shots))){if(role)PACK_ROLES.set(v,role);return v;}}catch(_){}}
    return null;
}
const PACK_ROLES=new WeakMap();
/* Build asset + storyboard + merge nodes from a production pack.
 * files: [{path:"<name>/<rel>", url?, file?}] ; pack: {pack_id,name,folder}|null ; htmlPath: the chosen page. */
async function buildFromPack({files,htmlPath,pack,title}){
    if(!canvas)throw new Error('请先打开画布');
    if(!files.some(f=>f.path===htmlPath))throw new Error('没有找到制作包页面');
    const readText=async f=>f.file?await f.file.text():await (await fetch(f.url)).text();
    const plan=await planPackImport(files,htmlPath,readText);
    if(plan.mode==='series')return buildSeries({files,pack,plan,readText});
    const project=plan.project;htmlPath=plan.htmlPath;
    const {root,find,urlFor,uploadImage}=packFileHelpers(files,htmlPath);
    const str=packStr;
    const at=viewportCenter();
    const x0=Math.round(at.x-1400),y0=Math.round(at.y-300);
    const created=[];
    const drama=isDramaProject(project);
    return buildNodesFromProject({project,root,title,pack,find,urlFor,uploadImage,str,x0,y0,created,drama,extra:{page:htmlPath}});
}
/* ---------- 连续剧（分集）制作包 ----------
 * 新结构（全自动影视 Skills 1.7 起）：总文件夹放唯一一份资产清单（dh-project-data.series.groups），
 * 每个「第01-05集」子文件夹放本组的分镜列表 / 分镜提示词（series.group、series.assets_page）。
 * 旧结构：每个子文件夹里复制一份资产清单（只有资产、没有分镜），分镜页带 episode_range。
 * 同一部剧在画布上只建一个资产节点（pack.series 相同即复用），各组的故事板 / 分镜 / 合并节点都连到它。 */
function seriesOf(project){
    if(!project)return null;
    const s=project.series&&typeof project.series==='object'?project.series:null;
    const title=packStr(project.title);
    if(s&&packStr(s.title))return {key:packStr(s.title),group:packStr(s.group),assetsPage:packStr(s.assets_page),range:s.episode_range||project.episode_range||null};
    if(project.episode_range&&typeof project.episode_range==='object'){
        const m=title.match(/^(.*?)[_\s-]*(第\s*\d+(?:\s*[-–~至到]\s*\d+)?\s*集)$/);
        return {key:m?m[1]:title,group:m?m[2]:title,assetsPage:'',range:project.episode_range};
    }
    return null;
}
const isShotPage=p=>/分镜列表|shotlist/i.test(p);
function groupStart(g){return Number(g.range?.start)||Number((g.label.match(/\d+/)||[])[0])||0;}
async function planPackImport(files,htmlPath,readText){
    const root=htmlPath.split('/')[0];
    const pages=files.filter(f=>/\.html?$/i.test(f.path)&&f.path.startsWith(root+'/'));
    const cache=new Map();
    const read=async f=>{if(!cache.has(f.path)){let p=null;try{p=parseProject(await readText(f));}catch(_){}cache.set(f.path,p);}return cache.get(f.path);};
    const chosen=await read(files.find(f=>f.path===htmlPath));
    if(!chosen)throw new Error('页面里没有制作包数据（dh-project-data）。请用「全能数字人 Skills」或「全自动影视 Skills」生成的页面');
    const top=pages.filter(f=>f.path.split('/').length===2);
    const shotPages=[];
    for(const f of top.slice().sort((a,b)=>Number(!isShotPage(a.path))-Number(!isShotPage(b.path)))){const p=await read(f);if(p&&(p.shots||[]).length)shotPages.push({f,p});}
    // 页面自己声明是分镜列表页（feihou-pack-page=shotlist）的排最前，不依赖文件名。
    shotPages.sort((a,b)=>Number(PACK_ROLES.get(b.p)==='shotlist')-Number(PACK_ROLES.get(a.p)==='shotlist'));
    const assetPage=async()=>{for(const f of top){const p=await read(f);if(p&&(p.assets||[]).length&&!(p.shots||[]).length)return {f,p};}return null;};
    if(shotPages.length){
        const pick=shotPages.find(x=>x.f.path===htmlPath)||shotPages[0];
        const info=seriesOf(pick.p);
        // 单集制作包：三页数据相同，原样导入（选中的页面没有分镜时改用带分镜的那页）。
        if(!info){const own=(chosen.shots||[]).length;return {mode:'single',project:own?chosen:pick.p,htmlPath:own?htmlPath:pick.f.path};}
        const shared=await assetPage();
        return {mode:'series',key:info.key,asset:shared?{path:shared.f.path,project:shared.p}:null,
            assetsPageRel:info.assetsPage,groups:[{path:pick.f.path,project:pick.p,label:info.group||pick.p.title,range:info.range}],single:true};
    }
    // 总文件夹：最上层只有资产清单，分镜在各子文件夹里。
    const shared=await assetPage();
    const dirs=new Map();
    for(const f of pages){const parts=f.path.split('/');if(parts.length!==3)continue;const d=parts[1];if(!dirs.has(d))dirs.set(d,[]);dirs.get(d).push(f);}
    const groups=[];
    for(const [dir,list] of dirs){
        for(const f of list.sort((a,b)=>Number(!isShotPage(a.path))-Number(!isShotPage(b.path)))){
            const p=await read(f);if(!p||!(p.shots||[]).length)continue;
            const info=seriesOf(p);groups.push({path:f.path,project:p,label:info?.group||dir,range:info?.range||null,dir});break;
        }
    }
    if(shared&&groups.length){
        groups.sort((a,b)=>groupStart(a)-groupStart(b)||a.label.localeCompare(b.label,'zh-Hans-CN',{numeric:true}));
        const key=packStr(shared.p.series?.title)||seriesOf(groups[0].project)?.key||packStr(shared.p.title);
        return {mode:'series',key,asset:{path:shared.f.path,project:shared.p},groups,single:false};
    }
    return {mode:'single',project:chosen,htmlPath};
}
function chooseSeriesGroups(plan){
    return new Promise(resolve=>{
        const box=document.createElement('div');box.className='pk-dialog-wrap';
        const rows=plan.groups.map((g,i)=>`<label class="pk-group-row"><input type="checkbox" data-g="${i}" ${i===0?'checked':''}><span>${esc(g.label)}</span><em>${(g.project.shots||[]).length} 镜</em></label>`).join('');
        box.innerHTML=`<div class="pk-dialog pk-series-dialog"><h3>导入连续剧「${esc(plan.key)}」</h3>
          <p>这部剧共 ${plan.groups.length} 组分集，资产清单共 ${(plan.asset?.project.assets||[]).length} 项资产。资产节点全剧共用一个；勾选要导入的分集组，每组建一套故事板 / 分镜 / 合并节点。之后也可以再拖入某个分集文件夹单独导入。</p>
          <div class="pk-group-tools"><button type="button" data-a="all">全选</button><button type="button" data-a="none">全不选</button></div>
          <div class="pk-group-list">${rows}</div>
          <div class="pk-dialog-acts"><button type="button" data-a="ok" class="pk-primary">导入所选分集</button><button type="button" data-a="assets">只导入资产</button><button type="button" data-a="cancel">取消</button></div></div>`;
        document.body.append(box);
        box.addEventListener('click',e=>{
            const a=e.target.closest('[data-a]')?.dataset.a;if(!a)return;
            const boxes=[...box.querySelectorAll('[data-g]')];
            if(a==='all'||a==='none'){boxes.forEach(b=>{b.checked=a==='all';});return;}
            box.remove();
            resolve(a==='cancel'?null:a==='assets'?[]:boxes.filter(b=>b.checked).map(b=>plan.groups[Number(b.dataset.g)]));
        });
    });
}
function nodesBottom(list){
    let bottom=-Infinity;
    for(const n of list){try{const r=layout(n);bottom=Math.max(bottom,n.y+r.height);}catch(_){}}
    return bottom;
}
async function buildSeries({files,pack,plan,readText}){
    const key=plan.key;
    let picked=plan.groups;
    if(!plan.single){picked=await chooseSeriesGroups(plan);if(!picked)throw new Error('已取消导入');}
    // 分集文件夹单独导入、资产清单在上一级文件夹：重新登记上一级文件夹，资产图和页面路径才能找到。
    let asset=plan.asset;
    let existing=nodes.find(n=>n.type==='pack-assets'&&n.pack?.series===key)||null;
    if(!asset&&!existing&&plan.assetsPageRel){
        const {find}=packFileHelpers(files,picked[0].path);
        const f=find(plan.assetsPageRel,true);
        if(f){const p=parseProject(await readText(f));if(p)asset={path:f.path,project:p};}
        else if(!plan.retried&&pack?.folder&&/^\.\.[\\/]/.test(plan.assetsPageRel)){
            const folder=pack.folder.replace(/[\\/]+$/,'');
            const parentPath=folder.replace(/[\\/][^\\/]+$/,'');
            const groupDir=folder.split(/[\\/]/).pop();
            if(parentPath&&parentPath!==folder){
                const d=await api('local-import',{path:parentPath});
                const rootName=String(d.files?.[0]?.path||d.html||'').split('/')[0];
                const regroup=picked.map(g=>({...g,path:rootName+'/'+groupDir+'/'+g.path.split('/').slice(1).join('/')}));
                return buildSeries({files:d.files,pack:{pack_id:d.pack_id,name:d.name,folder:d.folder},plan:{...plan,groups:regroup,single:true,retried:true},readText});
            }
        }
    }
    const at=viewportCenter();
    const created=[];let assetNode=existing;
    if(!assetNode){
        // 没有共用资产清单时（拖入单个分集且画布上还没有这部剧）退回用本组页面里带的资产。
        const src=asset||{path:picked[0]?.path,project:{...picked[0]?.project,shots:[]}};
        if(!src.path)throw new Error('没有找到资产清单');
        const h=packFileHelpers(files,src.path);
        const r=await buildNodesFromProject({project:{...src.project,shots:[]},root:h.root,title:key,pack,find:h.find,urlFor:h.urlFor,uploadImage:h.uploadImage,str:packStr,
            x0:Math.round(at.x-1400),y0:Math.round(at.y-300),created,drama:isDramaProject(src.project),extra:{page:asset?src.path:'',series:key},quiet:true});
        assetNode=r.assetNode;
    }
    if(!assetNode)throw new Error('资产清单里没有资产');
    const groups=[];
    let y=Math.max(assetNode.y,nodesBottom(nodes.filter(n=>n!==assetNode&&n.pack?.series===key))+160);
    for(const g of picked){
        const h=packFileHelpers(files,g.path);
        const groupTitle=`${key} · ${g.label}`;
        const r=await buildNodesFromProject({project:g.project,root:h.root,title:groupTitle,pack,find:h.find,urlFor:h.urlFor,uploadImage:h.uploadImage,str:packStr,
            x0:assetNode.x,y0:y,created:[],drama:isDramaProject(g.project),extra:{page:g.path,series:key},sharedAssetNode:assetNode,quiet:true});
        groups.push({...r,label:g.label});created.push(...[r.boardNode,r.shotsNode,r.mergeNode].filter(Boolean));
        y=nodesBottom([r.boardNode,r.shotsNode,r.mergeNode].filter(Boolean))+160;
    }
    const all=[assetNode,...created];
    selectedId=assetNode.id;selectedIds=[];selectedImage={nodeId:'',index:-1};
    fitNodes(all);render();scheduleSave();
    const first=groups[0]||{};
    return {assetNode,shotsNode:first.shotsNode||null,mergeNode:first.mergeNode||null,boardNode:first.boardNode||null,
        project:{...(asset?.project||first.project||{}),title:key},groups,series:key,reusedAssets:Boolean(existing)};
}
function isDramaProject(project){
    // 「全自动影视」制作包：带故事板提示词 / 参考音视频路径，结构与数字人包略有不同。
    return Boolean(project.project_choices||(project.shots||[]).some(x=>x&&typeof x==='object'&&('board_prompt_zh' in x||'board_prompt_en' in x||Array.isArray(x.audio_refs))));
}
/* 制作包文件的指纹（大小 + 修改时间）：重新载入时路径相同但指纹变了，也算换了文件（用户要求：改了图、文件名不变也要换上）。 */
function packStamp(f){return f?`${f.size??''}:${f.mtime??''}`:'';}
/* 制作包文件查找与上传（导入和「重新载入」共用）。files: [{path:"<name>/<rel>", url?, file?}]，htmlPath 为当前页面。 */
function packFileHelpers(files,htmlPath){
    const root=htmlPath.split('/')[0];
    const base=htmlPath.slice(0,htmlPath.lastIndexOf('/'));
    // 页面引用制作包文件夹上一级的文件（../02_设定图/P1.png）时保留 ..：后端按同样的写法登记了这些文件（outside_refs）。
    const norm=parts=>{const out=[];for(const p of parts){if(!p||p==='.')continue;if(p==='..'){if(out.length>1&&out[out.length-1]!=='..')out.pop();else if(out.length)out.push('..');else return '';}else out.push(p);}return out.join('/');};
    const byPath=new Map(files.map(f=>[f.path.toLowerCase(),f]));
    const find=(rel,fromHtml)=>{
        rel=String(rel||'').replace(/\\/g,'/');try{rel=decodeURIComponent(rel);}catch(_){}
        const tries=[fromHtml?norm([...base.split('/'),...rel.split('/')]):'',norm([root,...rel.split('/')])].filter(Boolean);
        for(const t of tries){const f=byPath.get(t.toLowerCase());if(f)return f;}
        const name=rel.split('/').pop().toLowerCase();
        const same=files.filter(f=>f.path.split('/').pop().toLowerCase()===name);
        return same.length===1?same[0]:null;
    };
    const urlCache=new Map();
    const urlFor=async f=>{
        if(urlCache.has(f.path))return urlCache.get(f.path);
        // Uploaded copies work for every engine (API video models cannot read the pack's local URLs).
        const blob=f.file||await (await fetch(f.url)).blob();
        const file=blob instanceof File?blob:new File([blob],f.path.split('/').pop(),{type:blob.type});
        const [u]=await uploadFiles([file]);
        urlCache.set(f.path,u);return u;
    };
    const uploadImage=async f=>{
        // Images used as generation references are always uploaded, so API models can read them.
        const blob=f.file||await (await fetch(f.url)).blob();
        const file=blob instanceof File?blob:new File([blob],f.path.split('/').pop(),{type:blob.type||'image/png'});
        const [u]=await uploadFiles([file]);return u;
    };
    return {root,find,urlFor,uploadImage};
}
/* 按制作包数据建一条资产行（含生成框）；没有可用内容时返回 null。导入和「重新载入」共用。 */
async function assetRowFromPack(assetNode,a,{find,uploadImage},{drama,ratio}){
    const str=packStr;
    const id=str(a.id);if(!id)return null;
    const locked=a.kind==='locked';
    const row={id,name:str(a.name)||str(a.asset_id)||id,use:str(a.use),kind:locked?'locked':'generated',referenceIds:Array.isArray(a.reference_ids)?a.reference_ids.map(str).filter(Boolean):[],
        prompt:str(a.prompt_zh)||str(a.prompt)||str(a.prompt_en),override:null,fromPack:true};
    row.savedPrompt=row.prompt;
    if(locked){
        const file=str(a.file);
        let img=null;
        if(file.startsWith('data:')){const blob=await (await fetch(file)).blob();[img]=await uploadFiles([new File([blob],id+'.png',{type:blob.type})]);}
        else if(file){const f=find(file,true);if(!f)throw new Error(`找不到 ${id} 的参考图：${file}`);img=await uploadImage(f);row.packFile=f.path;row.packStamp=packStamp(f);}
        if(!img)return null;
        const c=makeImageChild(assetNode,row,{images:[{...img,name:id}]});row.childId=c.id;row.chosenUrl=img.url;row.savedUrl=img.url;
    }else{
        // 影视包里已经生成过的资产（带 file）直接作为定稿图带进来，仍可在节点里重新生成。
        let img=null;const file=str(a.file);
        if(drama&&file&&!file.startsWith('data:')){const f=find(file,true);if(f){img=await uploadImage(f);row.packFile=f.path;row.packStamp=packStamp(f);}}
        const c=makeImageChild(assetNode,row,{promptDraftText:row.prompt,promptDraftHtml:escapeHtml(row.prompt),...(img?{images:[{...img,name:id}]}:{})});row.childId=c.id;
        if(img){row.chosenUrl=img.url;row.savedUrl=img.url;}
        const r=str(a.aspect_ratio);if(r&&r!==ratio)row.override={ratio:r};
    }
    return row;
}
/* 制作包里已有的分镜视频（shots[].video_file）：作为这一镜的定稿带进来，和「上传视频」效果一样，仍可重新生成。
   找不到文件就跳过，不报错、不影响其余镜头；同一个文件只挂一次；用户手动选过的定稿（pinned）不覆盖，只放进候选。 */
async function attachPackVideo(node,row,s,{find,urlFor}){
    const file=packStr(s.video_file);
    if(!file||file.startsWith('data:'))return false;
    const f=find(file,true);
    if(!f)return false;
    const c=childOf(row)||shotChild(node,row,shotEffective(node,row).engine);
    if(!c)return false;
    // 同一文件且内容没变才跳过；老画布没记指纹的视频当作没变（避免整片重传）。
    if((c.uploadedMedia||[]).some(m=>m.packFile===f.path&&(m.packStamp===undefined||m.packStamp===packStamp(f))))return false;
    const u=await urlFor(f);   // 上传一份副本：API 视频模型、H3 接续、合并都读得到
    c.uploadedMedia=[{...u,name:f.path.split('/').pop(),kind:'video',uploaded:true,packFile:f.path,packStamp:packStamp(f)},...(c.uploadedMedia||[]).filter(m=>m.url!==u.url&&m.packFile!==f.path)];
    if(!row.pinned||!row.chosenUrl){
        row.chosenUrl=u.url;
        row.savedUrl=u.url;                       // 文件本来就在制作包里，不再往「分镜视频」写一份
        row.savedPath=f.path.replace(/^[^/]+\//,'');
    }
    return true;
}
/* 按页面建一镜的文件类参考（参考视频 video_refs、参考音频 audio_refs、音色参考 audio_references / voice_reference / audio_file / audio_files）。
   导入和「重新载入」共用；每条都带 packFile（制作包里的路径），重新载入时据此识别、不重复添加。
   old：这一镜原来的参考，同一个文件沿用原来上传好的地址，不再上传一遍（老版本导入的没有 packFile，按文件名认）。 */
async function packShotFileRefs(s,{find,urlFor},{drama,catalog},old=[]){
    const str=packStr,out=[];
    const base=f=>f.path.split('/').pop();
    // 只有路径和指纹都一样才沿用原来上传的地址；文件名不变、内容换了就重新上传（老画布没记指纹的第一次会重传一次）。
    const reuse=f=>old.find(r=>r.type==='file'&&r.packFile===f.path&&r.packStamp===packStamp(f))?.url;
    const add=async(f,kind)=>{
        if(!f||out.some(r=>r.packFile===f.path))return;
        const url=reuse(f)||(await urlFor(f)).url;
        out.push({type:'file',url,name:base(f),kind,packFile:f.path,packStamp:packStamp(f)});
    };
    for(const v of Array.isArray(s.video_refs)?s.video_refs:[])await add(find(v,drama),'video');
    let audios=Array.isArray(s.audio_references)?s.audio_references:(s.voice_reference?[{file:s.voice_reference}]:s.audio_file?[{file:s.audio_file}]:[]);
    const hasAudioRefs=drama&&Array.isArray(s.audio_refs)&&s.audio_refs.length;
    // 没写每镜参考音频时，退一步用 audio_files（每项 {file} / {id} / 文件名）：用户反馈按这个字段填了音色参考，导入后画布里一条音频都没有。
    // 显式 audio_references: [] 表示这镜不要音频，不回退。
    const fallback=!Array.isArray(s.audio_references)&&!audios.length&&!hasAudioRefs&&Array.isArray(s.audio_files);
    if(fallback)audios=s.audio_files;
    if(hasAudioRefs)for(const v of s.audio_refs)await add(find(v,true),'audio');
    // 全自动影视 Skills 1.8 起，构建器会按 audio_refs 再写一份 audio_references（给 Easy H3 加载器读）：已按 audio_refs 加过就不再重复添加。
    if(hasAudioRefs)audios=[];
    for(const a of audios){
        const item=typeof a==='string'?(catalog.has(a)?{id:a}:{file:a}):a||{};
        const fileName=str(item.file)||str(catalog.get(str(item.id))?.file);
        await add(fileName&&find(fileName,fallback),'audio');
    }
    return out;
}
/* 按制作包数据建一条分镜行（参考音频 / 视频会上传）。导入和「重新载入」共用。 */
async function shotRowFromPack(s,project,{find,urlFor},{drama,catalog}){
    const str=packStr;
    const id=str(s.id);if(!id)return null;
    const refs=(Array.isArray(s.references)?s.references:[]).map(x=>({type:'asset',id:str(x)})).filter(r=>r.id);
    refs.push(...await packShotFileRefs(s,{find,urlFor},{drama,catalog}));
    const prompt=str(s.prompt_zh)||str(s.prompt)||str(s.prompt_en);
    const frames=normFrames(s.continuation_frames??project.continuation_frames);
    const transition=frames==='0+0'?'cut':normTransition(s.transition??project.transition);
    return {id,title:str(s.title),seconds:Number(s.seconds)||5,speech:str(s.speech)||(drama?str(s.sound_prompt):''),refs,prompt,boardPrompt:str(s.nl_prompt_zh)||str(s.nl)||str(s.board_prompt_zh),boardAction:str(s.action),boardCamera:str(s.camera),boardScene:str(s.scene),boardContinuity:str(s.continuity),boardGridCount:Number(s.board_grid_count)||0,savedPrompt:prompt,override:null,kind:'shot',fromPack:true,
        transition,contextFrames:frames==='0+0'?'':frames,...(layoutKey(s.board_grid_count)?{gridCount:Number(s.board_grid_count)}:{})};
}
async function buildNodesFromProject({project,root,title,pack,find,urlFor,uploadImage,str,x0,y0,created,drama,extra,sharedAssetNode,quiet}){
    // ---- assets ----
    const assets=sharedAssetNode?[]:(project.assets||[]).filter(a=>a&&typeof a==='object');
    // 连续剧的分集组共用一个资产节点：不再新建，直接连到它。
    let assetNode=sharedAssetNode||null;
    // 资产节点只放资产清单里的条目；分镜里的故事板提示词不再自动变成「KF-镜号」资产行（分镜节点并不引用它们）。
    const boardShots=[];
    if(assets.length||boardShots.length){
        const m=defaultImageModel();
        let resolution='2k';try{resolution=htmlAssetResolution(project.resolution||'');}catch(_){}
        const ratio=str(project.aspect_ratio)||'16:9';
        assetNode=newNode('pack-assets',{customTitle:`资产节点 · ${title||project.title||''}`,title:'资产',batch:{model:m?.key||'',ratio,resolution},concurrency:3,x:x0,y:y0});
        for(const a of assets){
            const row=await assetRowFromPack(assetNode,a,{find,uploadImage},{drama,ratio});
            if(row)assetNode.rows.push(row);
        }
        // 每镜故事板关键帧：作为资产条目生成（编号 KF-镜号），生成后可在分镜节点里用「+资产」引用。
        for(const sh of boardShots){
            const sid=str(sh.id);if(!sid)continue;
            const prompt=str(sh.board_prompt_zh)||str(sh.board_prompt_en);
            const row={id:'KF-'+sid,name:`${sid} 故事板${str(sh.title)?' · '+str(sh.title):''}`,use:'故事板关键帧',kind:'generated',
                referenceIds:Array.isArray(sh.board_reference_ids)?sh.board_reference_ids.map(str).filter(Boolean):[],prompt,savedPrompt:prompt,override:null,fromPack:false,boardFor:sid};
            const c=makeImageChild(assetNode,row,{promptDraftText:prompt,promptDraftHtml:escapeHtml(prompt)});row.childId=c.id;
            assetNode.rows.push(row);
        }
        nodes.push(assetNode);created.push(assetNode);
    }
    // ---- shots ----
    const shots=(project.shots||[]).filter(s=>s&&typeof s==='object');
    let shotsNode=null,mergeNode=null,boardNode=null;
    if(shots.length){
        const models=drama?shots.map(x=>String(x.model||'').toLowerCase()).filter(Boolean):[];
        // 全自动影视 Skills 用根字段 prompt_format（h3 / seedance）；数字人包用 prompt_model。
        const declared=String(project.prompt_format||project.prompt_model||'').toLowerCase();
        const format=declared==='seedance'?'seedance':declared==='h3'?'h3'
            :models.length&&models.every(m=>/h3|minimax/.test(m))?'h3':models.length&&models.every(m=>/seedance/.test(m))?'seedance':'any';
        shotsNode=newNode('pack-shots',{customTitle:`分镜节点 · ${title||project.title||''}`,title:'分镜',format,formatLocked:format!=='any',w:SHOTS_DEFAULT_W,
            batch:{engine:defaultEngine(format),ratio:str(project.aspect_ratio)||'16:9',h3Res:'480P',apiRes:''},h3:{turbo:true,steps:9,firstSteps:4},concurrency:format==='h3'?1:2,
            x:x0+(assetNode?1280:0),y:y0});
        const catalog=new Map((project.audio_references||[]).filter(a=>a&&a.id).map(a=>[String(a.id),a]));
        for(const s of shots){
            const row=await shotRowFromPack(s,project,{find,urlFor},{drama,catalog});
            if(row){
                shotsNode.rows.push(row);
                try{await attachPackVideo(shotsNode,row,s,{find,urlFor});}catch(_){}   // shotChild 要节点已存在，放在 push 之后
            }
        }
        nodes.push(shotsNode);created.push(shotsNode);
        mergeNode=newNode('pack-merge',{customTitle:`合并节点 · ${title||project.title||''}`,title:title||project.title||'成片',options:{transition:'cut',audio:'keep',resolution:'first',fade:0.5,musicVolume:0.3},x:shotsNode.x+SHOTS_DEFAULT_W+120,y:y0});
        nodes.push(mergeNode);created.push(mergeNode);
        if(assetNode)linkNodes(assetNode,shotsNode);
        linkNodes(shotsNode,mergeNode);
        // 宫格故事板：制作包里有 board_grid_count（1/2/4/6/8/9/12/16）的镜头，导入时建故事板节点：资产 → 故事板 → 分镜。
        const gridShots=shots.filter(s=>s&&s.board_grid_count!==undefined&&s.board_grid_count!==null);
        if(gridShots.length){
            const bad=gridShots.filter(s=>!layoutKey(s.board_grid_count)).map(s=>`${str(s.id)||'?'}（${JSON.stringify(s.board_grid_count)}）`);
            if(bad.length)later(()=>toast('这些镜头的宫格数不合法，已按子镜数估算，可在故事板节点里修改：'+bad.join('、')));
            const assetIds=assetNode?new Set(assetNode.rows.map(r=>r.id)):null;
            const m=defaultImageModel();
            boardNode=newNode('pack-board',{customTitle:`故事板节点 · ${title||project.title||''}`,title:'故事板',batch:{model:m?.key||'',style:'mono',resolution:'2k'},concurrency:3,
                cellRatio:str(project.aspect_ratio)||'16:9',colorRules:creativeText(project),x:shotsNode.x,y:y0});
            for(const s of gridShots){const row=boardRowFromShot(s,assetIds,boardNode.cellRatio);if(!row)continue;row.fromPack=true;row.savedPrompt=row.prompt;const c=makeImageChild(boardNode,row);row.childId=c.id;boardNode.rows.push(row);}
            if(boardNode.rows.length){
                shotsNode.x+=1280;mergeNode.x+=1280;
                nodes.push(boardNode);created.push(boardNode);
                if(assetNode)linkNodes(assetNode,boardNode);
                linkNodes(boardNode,shotsNode);
            }else boardNode=null;
        }
    }
    if(!created.length)throw new Error('制作包里既没有资产也没有镜头');
    const info={pack_id:pack?.pack_id||'',name:pack?.name||root,folder:pack?.folder||'',title:title||project.title||root,...(extra||{})};
    created.forEach(n=>{if(n.type!=='pack-merge')n.pack={...info};});
    if(!quiet){
        selectedId=created[0].id;selectedIds=[];selectedImage={nodeId:'',index:-1};
        fitNodes(created);
        render();scheduleSave();
    }
    return {assetNode,shotsNode,mergeNode,boardNode,project};
}
function fitNodes(list){
    try{
        const rs=list.map(n=>({...layout(n),x:n.x,y:n.y}));
        const minX=Math.min(...rs.map(r=>r.x)),minY=Math.min(...rs.map(r=>r.y)),maxX=Math.max(...rs.map(r=>r.x+r.width)),maxY=Math.max(...rs.map(r=>r.y+r.height));
        const s=Math.max(0.12,Math.min(0.8,(shell.clientWidth-120)/(maxX-minX),(shell.clientHeight-120)/(maxY-minY)));
        viewport.scale=s;viewport.x=shell.clientWidth/2-(minX+maxX)/2*s;viewport.y=shell.clientHeight/2-(minY+maxY)/2*s;applyViewport();
    }catch(_){}
}
function summarize(r){
    const a=r.assetNode?.rows||[],s=r.shotsNode?.rows||[];
    const gen=a.filter(x=>x.kind!=='locked').length,locked=a.length-gen;
    if(r.groups){
        // 连续剧：一个共用资产节点 + 每组一套故事板 / 分镜 / 合并节点。
        const shots=r.groups.reduce((n,g)=>n+(g.shotsNode?.rows||[]).length,0);
        const assetText=r.reusedAssets?`沿用画布上已有的「${r.series}」资产节点`:`共用资产节点（${gen} 条待生成资产、${locked} 张用户参考图）`;
        return {assets:gen,user_images:locked,shots,
            text:[assetText,r.groups.length?`${r.groups.length} 组分集（${r.groups.map(g=>g.label).join('、')}，共 ${shots} 个镜头，每组故事板 / 分镜 / 合并节点）`:''].filter(Boolean).join('、')};
    }
    return {assets:gen,user_images:locked,shots:s.length,
        text:[r.assetNode?`资产节点（${gen} 条待生成资产、${locked} 张用户参考图）`:'',r.boardNode?`故事板节点（${r.boardNode.rows.length} 镜宫格图）`:'',r.shotsNode?`分镜节点（${s.length} 个镜头）`:'',r.mergeNode?'合并节点':''].filter(Boolean).join('、')};
}
function pickHtml(paths){
    const pages=paths.filter(p=>/\.html?$/i.test(p));
    return pages.find(p=>/资产清单/.test(p))||pages.find(p=>/分镜列表|shotlist/i.test(p))||pages[0]||'';
}
/* Import from dropped / picked File objects (no folder path): nodes are not linked to a folder. */
async function importFromFiles(fileList,{chosen}={}){
    const files=fileList.map(f=>({path:String(f._assetPath||f.webkitRelativePath||f.name).replace(/\\/g,'/'),file:f}));
    // Give single loose files a common root so relative paths resolve.
    if(files.some(f=>!f.path.includes('/')))files.forEach(f=>{if(!f.path.includes('/'))f.path='包/'+f.path;});
    const htmlPath=chosen?files.find(f=>f.file===chosen)?.path:pickHtml(files.map(f=>f.path));
    if(!htmlPath)throw new Error('没有找到制作包 HTML');
    return buildFromPack({files,htmlPath,pack:null});
}
async function importFromFolderPath(path){
    const d=await api('local-import',{path});
    const r=await buildFromPack({files:d.files,htmlPath:d.html,pack:{pack_id:d.pack_id,name:d.name,folder:d.folder},title:d.title});
    const s=summarize(r);
    toast('已导入制作包：'+s.text+'，未开始生成');
    return r;
}
// opts.rethrow：影视工坊自己显示错误（画布的提示条只停 1.8 秒，在影视工坊里容易错过，看起来像「没反应」）。
async function pickAndImport(opts={}){
    try{
        const pick=await api('pick-folder',{});
        if(!pick.path)return null;
        return await importFromFolderPath(pick.path);
    }catch(e){if(opts.rethrow)throw e;toast(e.message||String(e));return null;}
}
/* The Windows client can tell us where a dropped file lives (WebView2 postMessageWithAdditionalObjects).
 * Older clients / the Mac client do not answer: we then fall back to asking the user. */
function hostWebview(){
    for(const w of [window,window.parent,window.top]){try{if(w?.chrome?.webview?.postMessageWithAdditionalObjects)return w.chrome.webview;}catch(_){}}
    return null;
}
function hostPathsOf(files){
    const wv=hostWebview(),list=Array.from(files||[]).filter(Boolean);
    if(!wv||!list.length)return Promise.resolve([]);
    const id='drop_'+Math.random().toString(36).slice(2);
    return new Promise(resolve=>{
        let timer=0;
        const on=e=>{const d=e.data;if(d&&d.type==='pack-drop-paths'&&d.id===id){finish(Array.isArray(d.paths)?d.paths:[]);}};
        const finish=v=>{clearTimeout(timer);try{wv.removeEventListener('message',on);}catch(_){}resolve(Array.isArray(v)?v:[]);};
        try{wv.addEventListener('message',on);timer=setTimeout(()=>finish([]),2500);wv.postMessageWithAdditionalObjects({type:'pack-drop-paths',id},list);}
        catch(_){finish([]);}
    });
}
function hostPathOf(file){return hostPathsOf([file]).then(paths=>paths[0]||'');}
function commonDroppedDirectory(paths){
    const dirs=paths.map(p=>String(p||'').split(/[\\/]/).filter(Boolean).slice(0,-1)).filter(p=>p.length);
    if(!dirs.length)return '';
    const n=Math.min.apply(null,dirs.map(p=>p.length));let i=0;
    while(i<n&&dirs.every(p=>p[i].toLowerCase()===dirs[0][i].toLowerCase()))i++;
    return dirs[0].slice(0,i).join('\\');
}
/* Folder on disk = the file's full path minus its path inside the dropped folder (keeping the dropped folder itself). */
async function droppedFolderPath(files,html){
    const list=Array.from(files||[]).filter(Boolean),probe=html||list[0];
    const rel=String(probe?._assetPath||probe?.webkitRelativePath||'').replace(/\\/g,'/').split('/').filter(Boolean);
    const paths=await hostPathsOf(list.length?list:[probe]);
    const full=paths[Math.max(0,list.indexOf(probe))]||paths[0]||'';
    if(!full)return '';
    const parts=full.split(/[\\/]/);
    if(rel.length>=2){
        const inside=rel.slice(1),tail=parts.slice(-inside.length);
        if(tail.join('/').toLowerCase()===inside.join('/').toLowerCase()){
            const root=parts.slice(0,parts.length-inside.length);
            if(root.length&&root[root.length-1].toLowerCase()===rel[0].toLowerCase())return root.join('\\');
        }
    }
    // OS folder drops often provide File.name but no webkitRelativePath. The HTML
    // file still tells us the pack root when it lives in the conventional html/ folder.
    const htmlDir=parts.map(p=>p.toLowerCase()).lastIndexOf('html');
    if(htmlDir>0)return parts.slice(0,htmlDir).join('\\');
    return commonDroppedDirectory(paths);
}
/* Called when the user drops a folder / HTML into the canvas import area. */
async function handleDroppedPack(files,chosen){
    const html=chosen||files.find(f=>/\.html?$/i.test(f.name));
    let project=null;try{project=html&&parseProject(await html.text());}catch(_){}
    if(!project)return false;
    // The Windows client knows the real folder: import it directly, exactly like "选择文件夹并导入".
    let folder='';try{folder=await droppedFolderPath(files,html);}catch(_){}
    if(folder){
        try{
            if(typeof closeSmartWorkflowTransferModal==='function')closeSmartWorkflowTransferModal();
            await importFromFolderPath(folder);
        }catch(e){toast('导入失败：'+(e.message||e));}
        return true;
    }
    const box=document.createElement('div');box.className='pk-dialog-wrap';
    box.innerHTML=`<div class="pk-dialog"><h3>导入制作包</h3><p>检测到制作包「${esc(project.title||html.name)}」：${(project.assets||[]).length} 项资产、${(project.shots||[]).length} 个镜头。</p>
      <p>建议选择这个制作包在电脑上的文件夹：定稿的图片、视频会写进文件夹，修改的提示词也能保存回 HTML。</p>
      <div class="pk-dialog-acts"><button type="button" data-a="pick" class="pk-primary">选择文件夹并导入（推荐）</button><button type="button" data-a="plain">直接导入（不关联文件夹）</button><button type="button" data-a="cancel">取消</button></div></div>`;
    document.body.append(box);
    const choice=await new Promise(resolve=>box.addEventListener('click',e=>{const a=e.target.closest('[data-a]')?.dataset.a;if(a)resolve(a);}));
    box.remove();
    if(choice==='cancel')return true;
    try{
        if(typeof closeSmartWorkflowTransferModal==='function')closeSmartWorkflowTransferModal();
        if(choice==='pick'){await pickAndImport();return true;}
        const r=await importFromFiles(files,{chosen:html});
        toast('已导入制作包：'+summarize(r).text+'（未关联文件夹，可在节点上点「关联文件夹」）');
    }catch(e){toast('导入失败：'+(e.message||e));}
    return true;
}

/* ================= create menu & import button ================= */
function installMenu(){
    const menu=document.getElementById('createMenu');
    const grid=menu?.querySelector('.create-menu-grid');
    if(!grid)return;
    const existing=[...grid.querySelectorAll('[data-pack-create]')];
    if(existing.length){
        // The 高级功能 heading and Remix Easy H3 card are added by another script, possibly after us: keep our cards right after it.
        const anchor=grid.querySelector('[data-create-type="remix-easy-h3-v2"]')||grid.querySelector('[data-create-type="remix-easy-h3-turbo"]')||grid.querySelector('[data-create-type="remix-easy-h3"]');
        if(anchor&&anchor.nextElementSibling!==existing[0]){let at=anchor;for(const b of existing){at.after(b);at=b;}}
        return;
    }
    const items=[['pack-assets','▦','资产节点','批量写提示词生成资产图'],['pack-board','🧩','故事板节点','按分镜生成宫格故事板预览'],['pack-shots','🎞','分镜节点','按镜头写提示词生成视频'],['pack-merge','⧉','合并节点','按顺序合并分镜视频']];
    let anchor=grid.querySelector('[data-create-type="remix-easy-h3-v2"]')||grid.querySelector('[data-create-type="remix-easy-h3-turbo"]')||grid.querySelector('[data-create-type="remix-easy-h3"]');
    for(const [type,icon,title,sub] of items){
        const b=document.createElement('button');b.type='button';b.className='create-card advanced-create-card';b.dataset.packCreate=type;
        b.innerHTML=`<span class="create-card-icon">${icon}</span><span><div class="create-card-title">${title}</div><div class="create-card-sub">${sub}</div></span>`;
        b.addEventListener('click',e=>{e.preventDefault();e.stopPropagation();const p=createMenuPoint||viewportCenter();closeCreateMenu();createManual(type,p);});
        if(anchor){anchor.after(b);anchor=b;}else grid.append(b);
    }
}
function installImportButton(){
    const zone=document.getElementById('smartWorkflowImportDropZone')||document.querySelector('.smart-workflow-import-drop');
    if(!zone||zone.parentElement.querySelector('[data-pack-import]'))return;
    const b=document.createElement('button');b.type='button';b.className='pk-import-btn';b.dataset.packImport='1';
    b.textContent='选择制作包文件夹导入（资产 / 分镜 / 合并节点）';
    b.addEventListener('click',e=>{e.preventDefault();e.stopPropagation();if(typeof closeSmartWorkflowTransferModal==='function')closeSmartWorkflowTransferModal();pickAndImport();});
    zone.after(b);
}
function install(){installMenu();installImportButton();}
new MutationObserver(install).observe(document.body,{childList:true,subtree:true});
install();

/* ================= styles ================= */
const css=`
.pk{display:flex;flex-direction:column;width:100%;height:100%;box-sizing:border-box;gap:8px;padding:10px;border-radius:16px;background:var(--panel);border:1px solid var(--line);box-shadow:0 10px 30px rgba(0,0,0,.12);color:var(--text);font-size:13px;min-height:0}
.pk-bar{display:flex;flex-direction:column;gap:10px;padding:12px 14px;border-radius:12px;flex:0 0 auto;
  background:linear-gradient(110deg,rgba(124,92,246,.20) 0%,rgba(96,125,255,.14) 45%,rgba(44,197,216,.12) 100%),var(--soft);
  border:1px solid rgba(124,92,246,.26)}
.pk-top{display:flex;align-items:center;gap:10px;min-height:40px}
.pk-acts-top{display:flex;align-items:center;gap:8px;flex-wrap:nowrap;justify-content:flex-end;flex:0 0 auto}
.pk-acts-top>*{flex-shrink:0;white-space:nowrap}
.pk-params{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;padding-top:10px;border-top:1px solid color-mix(in srgb,var(--strong) 10%,var(--line))}
.pk-batch-follow{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:30px;padding:0 11px!important;border-color:rgba(124,92,214,.48)!important;background:rgba(124,92,214,.10)!important;color:var(--text)!important;font-weight:750!important;white-space:nowrap;box-shadow:0 2px 8px rgba(76,58,146,.10)}
.pk-batch-follow svg{width:14px;height:14px;flex:none;stroke-width:2.2}
.pk-batch-follow:hover:not(:disabled){background:rgba(124,92,214,.18)!important;border-color:rgba(124,92,214,.78)!important;box-shadow:0 4px 12px rgba(76,58,146,.16)}
.pk-sum{display:flex;flex-direction:column;gap:2px;margin-right:auto;min-width:0;flex:1 1 auto;overflow:hidden}
.pk-sum>*{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pk-sum b{font-size:18px;font-weight:800;letter-spacing:.2px}.pk-sum span{color:var(--muted);font-size:12.5px}
.pk-bar label{display:flex;align-items:center;gap:6px;color:var(--muted);font-size:12px}
.pk select,.pk input{background:var(--soft);color:var(--text);border:1px solid var(--line);border-radius:8px;padding:4px 6px;font-size:12px;max-width:230px;outline:0;box-sizing:border-box}
.pk select{padding-right:22px;text-overflow:ellipsis}
.pk input[type=number]{width:64px}
.pk select:focus,.pk input:focus{border-color:var(--strong)}
.pk button{background:var(--soft);color:var(--text);border:1px solid var(--line);border-radius:9px;padding:5px 10px;font-size:12px;cursor:pointer;transition:transform .12s ease,box-shadow .12s ease,border-color .12s ease}
.pk button:hover:not(:disabled){border-color:var(--strong)}
.pk button:disabled{opacity:.45;cursor:default}
.pk .pk-primary,.pk-dialog .pk-primary{background:var(--strong);border-color:var(--strong);color:var(--strong-text);font-weight:900;box-shadow:0 10px 22px rgba(12,13,30,.16)}
.pk .pk-primary:hover:not(:disabled),.pk-dialog .pk-primary:hover{transform:translateY(-1px);box-shadow:0 6px 14px rgba(12,13,30,.18);border-color:var(--strong)}
.pk .pk-run{height:38px;padding:0 20px;font-size:14px;border-radius:10px;display:inline-flex;align-items:center;justify-content:center;gap:7px}
.pk .pk-run svg{width:16px;height:16px;flex:none}
.pk-acts-top button:not(.pk-run){height:34px;padding:0 12px;font-size:12.5px}
.pk ::-webkit-scrollbar{width:14px;height:14px}
.pk ::-webkit-scrollbar-track{background:transparent}
.pk ::-webkit-scrollbar-thumb{background:rgba(146,144,196,.55);border-radius:999px;border:3px solid transparent;background-clip:content-box;min-height:40px}
.pk ::-webkit-scrollbar-thumb:hover{background:rgba(98,102,143,.66);background-clip:content-box}
.pk ::-webkit-scrollbar-corner{background:transparent}
.pk-folder{font-size:12px;color:var(--muted);max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pk-hint{font-size:12px;color:#b7791f}
.pk-list{position:relative;flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:10px;padding-right:4px}
.pk-foot{display:flex;gap:8px}
.pk-pick{display:inline-flex;align-items:center;cursor:pointer;padding:0 2px}.pk-pick input{margin:0;width:15px;height:15px;cursor:pointer}
.pk-skipbar{width:100%;min-height:28px;flex:0 0 auto;border-radius:8px;border:1px solid var(--line);background:color-mix(in srgb,var(--soft) 60%,transparent);opacity:.5;color:var(--muted);font:inherit;font-size:12px;cursor:pointer;transition:opacity .15s,background .15s,border-color .15s}
.pk-skipbar:hover:not(:disabled){opacity:.85}
.pk-skipbar.on{opacity:1;background:rgba(255,140,40,.2);border-color:#ff8c28;color:#ffb066;font-weight:600}
.pk-row.is-skipped .pk-box{outline:2px solid #ff8c28;outline-offset:-2px}

.pk-skip{display:inline-flex;align-items:center;gap:4px;font-size:12px;color:var(--muted);white-space:nowrap;cursor:pointer}.pk-skip input{margin:0}
.pk-row.is-skipped .pk-skip{color:var(--text);font-weight:600}
.pk-skip-note{font-size:12px;color:var(--muted);border:1px dashed var(--line);border-radius:8px;padding:4px 8px;margin-bottom:6px}
.pk-row{display:grid;grid-template-columns:minmax(0,1fr) 310px;gap:12px;padding:10px;border-radius:12px;background:color-mix(in srgb,var(--soft) 55%,transparent);border:1px solid var(--line)}
.pk-left{min-width:0;display:flex;flex-direction:column}
.pk-head{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.pk-board-style{display:inline-flex;align-items:center;gap:4px;flex:none;white-space:nowrap;font-size:11px;color:var(--muted)}
.pk-board-style select{min-width:145px}
.pk .pk-idin{width:64px;font-weight:800;color:#0b9fb3;border-color:rgba(11,159,179,.5)}
.pk .pk-name{flex:0 1 180px;font-weight:700;font-size:13px}
.pk .pk-refs{flex:1 1 140px;max-width:none}
.pk .pk-x{margin-left:auto;padding:2px 8px;color:#dc2626}
.pk-sec{display:flex;align-items:center;gap:4px;color:var(--muted);font-size:12px}
.pk-updown{display:inline-flex;gap:2px}.pk-updown button{padding:2px 6px}
.pk-refline{display:flex;flex-wrap:wrap;align-items:center;gap:4px;margin-top:6px}
.pk-lbl{font-size:12px;color:var(--muted)}
.pk-ref-pop{position:fixed;left:0;top:0;z-index:2147483600;display:none;width:300px;max-width:42vw;padding:6px;border-radius:10px;background:var(--panel,#1c1a24);border:1px solid var(--line,#3a3646);box-shadow:0 10px 30px rgba(0,0,0,.45);pointer-events:none}
.pk-ref-pop img,.pk-ref-pop video{display:block;width:100%;max-height:300px;object-fit:contain;border-radius:6px;background:#000}
.pk-ref-pop-name{margin-top:5px;font-size:12px;color:var(--text,#eee);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pk-ref-pop-empty{padding:28px 8px;text-align:center;font-size:12px;color:var(--muted,#999)}
.pk-ref[data-pv]{cursor:default}
.pk-ref{display:inline-flex;align-items:center;gap:2px;font-size:11px;color:#b7791f;border:1px solid rgba(183,121,31,.5);border-radius:6px;padding:0 2px 0 6px}
.pk-ref.file{color:#0b9fb3;border-color:rgba(11,159,179,.45)}
.pk .pk-ref button{border:0;background:none;padding:0 4px;font-size:12px;color:inherit}
.pk .pk-mini{padding:2px 8px}
.pk-refline select{max-width:120px}
.pk-use{color:var(--muted);font-size:12px;margin:4px 0}
.pk .pk-idfix{display:inline-flex;align-items:center;justify-content:center;height:28px;padding:0 8px;border:1px solid rgba(11,159,179,.5);border-radius:8px;box-sizing:border-box}
.pk-board-src{display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden;line-height:1.5}
.pk-ref.pk-board-chip{color:#7c5cd6;border-color:rgba(124,92,214,.55);padding:0 6px}
.pk-ref.pk-board-chip.is-missing{color:#dc2626;border-color:rgba(220,38,38,.5)}
.pk-check{display:inline-flex;align-items:center;gap:6px;white-space:nowrap;cursor:pointer}
.pk-check input{appearance:auto;-webkit-appearance:checkbox;width:15px;height:15px;margin:0;accent-color:#9b7bea}
.pk-note{color:var(--muted);font-size:12px;margin-top:6px}
.pk-prompt{width:100%;flex:1;min-height:128px;margin-top:6px;resize:vertical;box-sizing:border-box;background:var(--soft);color:var(--text);border:1px solid var(--line);border-radius:8px;padding:8px;font:13px/1.6 inherit;font-family:inherit;outline:0}
.pk-prompt:focus{border-color:var(--strong)}
.pk-dirty{color:#d97706;font-size:12px;margin-top:4px}
.pk-left-acts{margin-top:8px}
.pk-right{display:flex;flex-direction:column;gap:6px;min-width:0}
.pk-box{position:relative;height:170px;border-radius:10px;background:var(--soft);border:1px dashed var(--line);display:flex;align-items:center;justify-content:center;overflow:hidden}
.pk-box img,.pk-box video{max-width:100%;max-height:100%;object-fit:contain;cursor:zoom-in}
.pk-box.is-queued{border-style:solid;border-color:rgba(190,163,239,.72);background:linear-gradient(135deg,rgba(191,166,238,.18),rgba(109,92,171,.16));}
.pk-queue-state{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:7px;text-align:center;color:#d8c9f3;padding:16px}
.pk-queue-state svg{width:28px;height:28px;color:#cbb5f0;animation:pk-queue-pulse 1.8s ease-in-out infinite}
.pk-queue-state strong{font-size:15px;font-weight:850;letter-spacing:.2px}
.pk-queue-state span{max-width:220px;color:var(--muted);font-size:11px;line-height:1.45}
.pk-queue-state b{padding:2px 8px;border-radius:999px;background:rgba(205,184,244,.22);color:#e9ddff;font-size:11px;font-weight:800}
@keyframes pk-queue-pulse{0%,100%{opacity:.62;transform:scale(.94)}50%{opacity:1;transform:scale(1.06)}}
.pk-box{position:relative}
.pk-hoverplay{position:absolute;inset:0;width:100%;height:100%;background:#000;cursor:zoom-in;z-index:2}
.pk-box.is-hoverplay .pk-play{display:none}
.pk-play{position:absolute;width:40px;height:40px;border-radius:50%;background:rgba(0,0,0,.55);color:#fff;display:flex;align-items:center;justify-content:center;cursor:pointer;font-size:16px}
.pk-box.is-busy{border:1px solid var(--strong)}
.pk-empty{color:var(--faint);font-size:12px}
.pk-busy{position:absolute;right:6px;bottom:6px;background:rgba(0,0,0,.6);color:#fff;border-radius:6px;padding:1px 6px;font-size:11px}
.pk-live{width:100%;height:100%;object-fit:contain;cursor:default}
.pk-busy.pk-busy-h3{bottom:14px}
.pk-prog{position:absolute;left:8px;right:8px;bottom:6px;height:4px;border-radius:3px;background:rgba(0,0,0,.35);overflow:hidden}
.pk-prog i{display:block;height:100%;border-radius:3px;background:var(--strong,#a68bdc);transition:width .4s ease}
.pk-prog.is-indeterminate i{animation:pk-prog-slide 1.4s ease-in-out infinite}
@keyframes pk-prog-slide{0%{transform:translateX(-100%)}100%{transform:translateX(340%)}}
.pk-audio{font-size:12px;color:var(--muted)}
.pk-set{display:grid;grid-template-columns:1.5fr 1fr 1fr;gap:6px}.pk-set.pk-asset-set{grid-template-columns:1fr 1fr}.pk-set label{display:grid;grid-template-rows:auto 1fr;gap:3px;min-width:0;color:var(--muted);font-size:10px;line-height:1.2}.pk-set select{max-width:none;width:100%;min-width:0}
.pk-board-set{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}
.pk-acts{display:flex;gap:6px}.pk-acts button{flex:1}
.pk-price{margin-left:auto;flex:0 0 auto;white-space:nowrap;padding:3px 9px;border-radius:999px;font-size:12px;font-weight:800;color:#e8c77a;background:rgba(232,199,122,.1);border:1px solid rgba(232,199,122,.28);cursor:help}
.pk-price.is-free{color:#8fd3a8;background:rgba(143,211,168,.1);border-color:rgba(143,211,168,.28)}
.pk .pk-price+.pk-x{margin-left:6px}
.pk .pk-action{display:inline-flex;align-items:center;justify-content:center;gap:6px;background:#d8c7f4;color:#33244d;border-color:#c4acec;font-weight:850;box-shadow:0 3px 10px rgba(124,92,214,.16)}
.pk .pk-action:hover:not(:disabled){background:#e3d6fa;border-color:#b89be7;transform:translateY(-1px);box-shadow:0 5px 14px rgba(124,92,214,.24)}
.pk .pk-action svg{width:14px;height:14px;flex:none;stroke-width:2.3}
.pk-cands{display:flex;gap:4px;flex-wrap:wrap}
.pk-cand-wrap{position:relative;display:inline-flex}
.pk .pk-cand-del{position:absolute;top:-6px;right:-6px;width:18px;height:18px;padding:0;border-radius:50%;border:0;background:rgba(220,38,38,.92);color:#fff;font-size:12px;line-height:18px;text-align:center;cursor:pointer;display:none;z-index:3}
.pk-cand-wrap:hover .pk-cand-del{display:block}
.pk .pk-cand-del:hover{background:#dc2626}
.pk .pk-cand{padding:0;width:44px;height:44px;overflow:hidden;border-radius:6px}
.pk-cand img,.pk-cand video{width:100%;height:100%;object-fit:cover;display:block;pointer-events:none}
.pk .pk-cand.on{outline:2px solid #0b9fb3;outline-offset:1px}
.pk-file{font-size:12px;color:var(--muted);word-break:break-all}.pk-file.ok{color:#16a34a}.pk-file.err{color:#dc2626}
.pk-merge{flex:1;min-height:0;display:grid;grid-template-columns:minmax(0,1fr) minmax(320px,1fr);gap:12px}
.pk-clip{display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:10px;border:1px solid var(--line);background:color-mix(in srgb,var(--soft) 55%,transparent)}
.pk-clip.off{opacity:.5}
.pk-clip video,.pk-clip img{width:96px;height:54px;object-fit:cover;border-radius:6px;background:#000;cursor:zoom-in}
.pk-box .pk-vthumb{background:#000}
.pk-num{width:22px;text-align:center;color:var(--muted)}
.pk-ctitle{flex:1;min-width:0;color:var(--muted);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pk-out{display:flex;flex-direction:column;gap:8px;align-items:stretch;justify-content:center;border:1px dashed var(--line);border-radius:12px;padding:10px;position:relative;min-height:0}
.pk-out .pk-final{width:100%;max-height:360px;object-fit:contain;background:#000;border-radius:8px}
.pk-out .pk-play{left:calc(50% - 20px);top:40%}
.pk-ff{font-size:12px;color:var(--muted);display:flex;flex-wrap:wrap;align-items:center;gap:6px}.pk-ff.ok{color:#16a34a}.pk-ff.err{color:#dc2626}.pk-ff div{width:100%}
.pk-ffbar{height:6px;border-radius:3px;background:var(--line);overflow:hidden}.pk-ffbar i{display:block;height:100%;background:var(--strong)}
.pk-lightbox{position:fixed;inset:0;z-index:100000;background:rgba(0,0,0,.82);display:flex;align-items:center;justify-content:center;cursor:zoom-out}
.pk-lightbox img,.pk-lightbox video{max-width:92vw;max-height:92vh;object-fit:contain;cursor:default}
.pk-dialog-wrap{position:fixed;inset:0;z-index:100001;background:rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center}
.pk-dialog{width:min(520px,92vw);background:var(--panel,#fff);color:var(--text,#111);border:1px solid var(--line,#ddd);border-radius:14px;padding:18px 20px;box-shadow:0 20px 60px rgba(0,0,0,.25);font-size:13px}
.pk-dialog h3{margin:0 0 8px;font-size:16px}.pk-dialog p{margin:6px 0;color:var(--muted,#555)}
.pk-dialog-acts{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}
.pk-dialog button{border:1px solid var(--line,#ddd);background:var(--soft,#f6f6f6);color:var(--text,#111);border-radius:8px;padding:7px 12px;cursor:pointer}
.pk-group-tools{display:flex;gap:6px;margin-top:10px}.pk-group-tools button{padding:3px 10px;font-size:12px}
.pk-group-list{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:6px;max-height:min(46vh,360px);overflow:auto;margin-top:8px}
.pk-group-row{display:flex;align-items:center;gap:6px;padding:6px 8px;border:1px solid var(--line,#ddd);border-radius:8px;cursor:pointer}
.pk-group-row span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.pk-group-row em{font-style:normal;font-size:11px;color:var(--muted,#777)}
.pk-import-btn{display:block;width:100%;margin-top:10px;padding:10px;border-radius:10px;border:1px dashed var(--strong);background:transparent;color:var(--text);cursor:pointer;font-size:13px}
`;
const style=document.createElement('style');style.id='canvas-pack-nodes-style';style.textContent=css;document.head.append(style);

Object.assign(window,{
    isPackNode,
    packNodeLayout:layout,
    packNodeBodyHtml:bodyHtml,
    packNodeRowParts:node=>rowParts.get(node)||null,
    packNodeAfterPatch:afterPatch,
    bindPackNodeControls:bind,
    packNodeChildIds:childIds,
    packChildNodes:node=>childIds(node).map(byId).filter(Boolean),
    clonePackNode:clonePack,
    packConnectAllowed:connectAllowed,
    packRenderHold:renderHold,
    packBeforeRender:captureFocus,
    packAfterRender:restoreFocus,
    buildPackNodesFromPack:buildFromPack,
    summarizePackImport:summarize,
    importPackFromFolderPath:importFromFolderPath,
    handleDroppedPack,
    packDroppedFolderPath:droppedFolderPath,
    // 工作台外壳把制作包拖放转给画布页前，用它判断画布已经加载完成。
    packCanvasReady:()=>{try{return Boolean(canvas);}catch(_){return false;}},
    createPackNode:createManual,
    linkPackNodes:linkNodes,
    pickAndImportPack:pickAndImport,
    packFillLazySelect:fillLazySelect,
});
})();
