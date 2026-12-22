"""Durable FeiHou canvas jobs. Never replay an ambiguous upstream submission."""
import asyncio, contextvars, json, os, re, shutil, threading, time, urllib.parse
from pathlib import Path
import httpx
from fastapi import APIRouter, HTTPException

_current = contextvars.ContextVar('durable_canvas_job', default=None)
class Submitted(Exception): pass
class ComfySubmitted(BaseException): pass
class NotSent(Exception): pass
# 这些错误发生时请求还没完整发到上游（连不上、发送中断），上游不可能已经创建任务：可以放心自动重新提交，不会重复扣费。
NOT_SENT_ERRORS = (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout, httpx.WriteError, httpx.WriteTimeout, httpx.ProxyError)
SUBMIT_RETRY_MESSAGE = '网络中断，任务还没有发出，联网后自动提交'


def network_error(exc):
    """异常（或它的起因）是否是网络传输错误。"""
    for _ in range(6):
        if exc is None:
            return False
        if isinstance(exc, (httpx.TransportError, ConnectionError)):
            return True
        exc = exc.__cause__ or exc.__context__
    return False

def cancel_comfy_prompt_sync(backend, prompt_id):
    """Cancel one ComfyUI prompt through its state-aware jobs API."""
    import urllib.request
    backend = str(backend or '').strip()
    prompt_id = str(prompt_id or '').strip()
    if not backend or not prompt_id:
        return False
    if not re.match(r'^https?://', backend, re.I):
        backend = 'http://' + backend
    url = backend.rstrip('/') + '/api/jobs/' + urllib.parse.quote(prompt_id, safe='') + '/cancel'
    request = urllib.request.Request(
        url, data=b'{}', headers={'Content-Type': 'application/json'}, method='POST')
    try:
        data = json.loads(urllib.request.urlopen(request, timeout=10).read())
        return bool(data.get('cancelled')) if isinstance(data, dict) else False
    except Exception:
        return False

def comfy_submit(request, backend, workflow):
    import urllib.request, urllib.error
    current=_current.get()
    if current is None:return json.loads(urllib.request.urlopen(request,timeout=10).read())['prompt_id']
    store,job=current
    # Each durable job gets its own ComfyUI clientId. ComfyUI keeps one socket
    # per clientId, so sharing the canvas-wide id let parallel/sequential jobs
    # evict each other's progress socket.
    comfy_client_id=job.get('comfy_client_id') or ('feihou-'+job['id'])
    try:
        body=json.loads(request.data.decode('utf-8'))
        body['client_id']=comfy_client_id
        if store.wants_live_preview(job):
            extra=body.get('extra_data') if isinstance(body.get('extra_data'),dict) else {}
            extra.setdefault('preview_method','auto')
            # VideoHelperSuite only streams animated (all-frames) video
            # previews when the workflow extras ask for it, which the ComfyUI
            # web page does but API prompts do not. Ignored without VHS.
            pnginfo=extra.get('extra_pnginfo') if isinstance(extra.get('extra_pnginfo'),dict) else {}
            wf=pnginfo.get('workflow') if isinstance(pnginfo.get('workflow'),dict) else {'nodes':[],'links':[]}
            wf_extra=wf.get('extra') if isinstance(wf.get('extra'),dict) else {}
            wf_extra.setdefault('VHS_latentpreview',True)
            wf_extra.setdefault('VHS_latentpreviewrate',0)
            wf['extra']=wf_extra;pnginfo['workflow']=wf;extra['extra_pnginfo']=pnginfo
            body['extra_data']=extra
        request.data=json.dumps(body).encode('utf-8')
        request.add_header('Content-Type','application/json')
    except Exception:
        comfy_client_id=str((job.get('payload') or {}).get('client_id') or '')
    store.update(job,status='submitting',backend=backend,comfy_client_id=comfy_client_id,workflow_snapshot=workflow,message='正在提交 ComfyUI')
    # Give the progress watcher a moment to open its socket first so the very
    # first progress/preview events of this prompt are not dropped by ComfyUI.
    store.wait_watcher_ready(job['id'],3.0)
    try:
        result=json.loads(urllib.request.urlopen(request,timeout=20).read())
        ident=result.get('prompt_id')
        if not ident:raise ValueError('未返回 prompt_id')
        store.update(job,upstream_task_id=ident,status='running',message='ComfyUI 排队或执行中')
        # A cancel can arrive while /prompt is still being submitted. Once
        # ComfyUI gives us the prompt id, immediately cancel that exact prompt.
        if job.get('cancel_requested'):
            cancelled = cancel_comfy_prompt_sync(backend, ident)
            store.update(job,status='dismissed',message='已取消 ComfyUI 任务' if cancelled else '已取消本地任务，ComfyUI 未确认上游状态')
    except urllib.error.HTTPError as exc:
        if 400<=exc.code<500:store.update(job,status='failed',message=store.g['comfy_prompt_error_message'](exc.code,exc.read().decode('utf-8','replace')))
        else:store.update(job,status='unknown',message='ComfyUI 提交状态待确认，请核对队列后补填 prompt_id')
    except Exception:store.update(job,status='unknown',message='ComfyUI 提交状态待确认，请核对队列后补填 prompt_id')
    raise ComfySubmitted()


# 提交前上传参考图的进度：显示在生成预览窗里（「正在上传参考图 3/8 · 45%」）。
# 上行慢或参考图多时这一步可能要好几分钟，以前预览窗只显示「正在生成」，看起来像卡死了。
_ref_uploads = {}
def reference_upload_begin(total):
    current = _current.get()
    if current is None:
        return
    _ref_uploads[current[1]['id']] = {'total': max(0, int(total or 0)), 'done': 0, 'at': 0.0, 'frac': 0.0}
    current[1].pop('ref_upload_done', None); current[1].pop('ref_upload_total', None)   # 重新上传（重试）时从 0 算
    reference_upload_progress(0.0, force=True)
def reference_upload_progress(frac, finished=False, force=False, note=''):
    current = _current.get()
    if current is None:
        return
    store, job = current
    if job.get('status') not in ('queued', 'submitting'):
        return
    state = _ref_uploads.setdefault(job['id'], {'total': 0, 'done': 0, 'at': 0.0, 'frac': 0.0})
    frac = max(0.0, min(1.0, float(frac or 0)))
    if finished:
        state['done'] += 1
        frac = 0.0
    state['frac'] = frac
    now = time.monotonic()
    if not (force or finished) and now - state['at'] < 0.5:
        return   # 每次更新都会写任务文件，限制频率
    state['at'] = now
    total, done = state['total'], state['done']
    if total:
        if done >= total:
            message = f'参考图已上传 {total}/{total}，正在提交'
        else:
            pct = int((done + frac) / total * 100)
            message = f'正在上传参考图 {done + 1}/{total} · {pct}%' + (f' · {note}' if note else '')
    else:
        message = (f'正在上传第 {done + 1} 张参考图 · {int(frac * 100)}%' + (f' · {note}' if note else '')) if not finished else f'已上传 {done} 张参考图'
    extra = {}
    if finished:
        # 记下已上传张数：传完进入生成阶段后，预览窗仍显示「参考图已上传 8/8」。
        extra = {'ref_upload_done': done, 'ref_upload_total': total or done}
    try:
        store.update(job, message=message, progress_message=message, **extra)
    except Exception:
        pass
def reference_upload_end():
    current = _current.get()
    if current is not None:
        _ref_uploads.pop(current[1]['id'], None)


# 3.7.0 一次返回多个结果的飞猴模型：图层拆分（content.image_urls，从下到上）、镜头切分（content.video_urls，按原顺序）。
# 只认这些模型，其他模型（如 MJ 四宫格）仍只取一个结果，行为不变。
MULTI_RESULT_MODELS = ('layer-decomposition', 'comfyui-miaoshou-segment-video')


def multi_result_urls(g, data, job):
    model = str((job.get('payload') or {}).get('model') or '').lower()
    if not any(key in model for key in MULTI_RESULT_MODELS):
        return []
    field = 'image_urls' if job['kind'] == 'image' else 'video_urls'
    for record in g['feihou_image_records'](data):
        value = record.get(field)
        if isinstance(value, list):
            urls = [u for u in value if isinstance(u, str) and u.startswith(('https://', 'http://'))]
            if len(urls) > 1:
                return list(dict.fromkeys(urls))
    return []


async def submit(client, url, **kwargs):
    current = _current.get()
    if current is None:
        return await client.post(url, **kwargs)
    store, job = current
    _ref_uploads.pop(job['id'], None)
    store.update(job, status='submitting', message='正在提交', progress_message='')
    try:
        response = await client.post(url, **kwargs)
        if 400 <= response.status_code < 500 and response.status_code not in (408, 429):
            store.update(job, status='failed', message='上游拒绝提交：'+response.text[:300])
            raise Submitted()
        response.raise_for_status()
        data = response.json()
        task_id = store.g['feihou_image_task_id'](data)
        if not task_id:
            raise ValueError('上游未返回任务 ID')
        store.update(job, upstream_task_id=task_id, status='running', message='生成中')
    except Submitted:
        raise
    except NOT_SENT_ERRORS:
        store.update(job, status='queued', message=SUBMIT_RETRY_MESSAGE)
        raise NotSent()
    except Exception:
        store.update(job, status='unknown', message='提交时网络中断，不确定 API 站是否收到了任务。可在 API 站「任务记录」里查看：有这条任务就把任务 ID 粘贴过来接回结果；没有就点「重新提交」')
    raise Submitted()

class JobStore:
    def __init__(self, g, root=None):
        self.g = g
        self.write_lock = threading.RLock()
        self.root = Path(root or Path(g['DATA_DIR'])/'generation_jobs')
        self.root.mkdir(parents=True, exist_ok=True)
        self.jobs = {}
        self.workers = {}
        self.watcher_ready = {}
        for path in self.root.glob('job_*.json'):
            job = json.loads(path.read_text('utf-8'))
            self.jobs[job['id']] = job
            if job['status'] == 'submitting' or (job['status']=='running' and not job.get('upstream_task_id')):
                self.update(job, status='unknown', message='提交时程序中断，请核对 API 站任务记录，勿重复生成')
    def update(self, job, **values):
        # The ComfyUI submit runs in a worker thread while the progress watcher
        # writes from the event loop; serialise writes so they never share a
        # half-written temp file (which used to flip a submitted job to unknown).
        with self.write_lock:
            job.update(values, updated_at=time.time())
            path = self.root/(job['id']+'.json')
            temp = path.with_suffix('.tmp')
            with temp.open('w', encoding='utf-8') as f:
                json.dump(job,f,ensure_ascii=False)
                f.flush(); os.fsync(f.fileno())
            os.replace(temp,path)
    def start(self, job):
        if job['status'] in ('unknown','failed','succeeded','dismissed'):return
        existing=self.workers.get(job['id'])
        if existing and not existing.done():return
        self.workers[job['id']]=asyncio.create_task(self.run(job))
    def wants_live_preview(self, job):
        payload = job.get('payload') or {}
        name = str(payload.get('workflow_json') or '')
        return str(payload.get('type') or '') == 'minimax-h3' or 'Remix-Easy-H3' in name
    def watcher_event(self, ident):
        event = self.watcher_ready.get(ident)
        if event is None:
            event = self.watcher_ready[ident] = threading.Event()
        return event
    def wait_watcher_ready(self, ident, timeout):
        event = self.watcher_ready.get(ident)
        if event is not None:
            event.wait(timeout)
    def comfy_node_title(self, job, node_id):
        node = (job.get('workflow_snapshot') or {}).get(str(node_id)) or {}
        if not isinstance(node, dict):
            return str(node_id)
        meta = node.get('_meta') if isinstance(node.get('_meta'), dict) else {}
        return str(meta.get('title') or node.get('class_type') or node_id)
    async def watch_comfy_progress(self, job):
        """Mirror ComfyUI progress and preview frames into the durable job record.

        Keeps reconnecting until the job is terminal; a dropped socket or a
        ComfyUI restart must not silently end live progress for the job."""
        ready = self.watcher_event(job['id'])
        try:
            from websockets.asyncio.client import connect
        except Exception:
            ready.set()
            return
        final = ('succeeded', 'failed', 'dismissed', 'unknown')
        state = {'progress_at': 0.0, 'preview_at': 0.0, 'stages': [], 'last_node': '',
                 'anim': None, 'anim_at': 0.0, 'anim_seq': 0}
        def own(prompt_id):
            prompt_id = str(prompt_id or '')
            upstream = str(job.get('upstream_task_id') or '')
            # Before /prompt returns we do not know our id yet; the socket is
            # private to this job, so accept events in that window.
            return not prompt_id or not upstream or prompt_id == upstream
        def handle_text(event):
            event_type = str(event.get('type') or '')
            data = event.get('data') or {}
            if not isinstance(data, dict) or not own(data.get('prompt_id')):
                return
            if event_type == 'progress':
                current = float(data.get('value') or 0)
                total = float(data.get('max') or 0)
                if total <= 0:
                    return
                node = str(data.get('node') or state['last_node'] or '')
                if node and node not in state['stages']:
                    state['stages'].append(node)
                stage = state['stages'].index(node) + 1 if node in state['stages'] else 1
                now = time.monotonic()
                if now - state['progress_at'] < 0.25 and current < total and current > 1:
                    return
                state['progress_at'] = now
                label = f"采样 {int(current)}/{int(total)} 步"
                if len(state['stages']) > 1:
                    label = f"第 {stage} 段 · " + label
                self.update(job, progress=max(0.0, min(1.0, current / total)),
                    progress_current=current, progress_total=total, progress_stage=stage,
                    progress_node=node, progress_message=label)
            elif event_type == 'executing':
                node = data.get('node')
                if node is None:
                    return
                state['last_node'] = str(node)
                self.update(job, progress_node=str(node),
                    progress_message='执行：' + self.comfy_node_title(job, node)[:40])
            elif event_type == 'VHS_latentpreview':
                # A new animated preview sequence (also sent again for the
                # second sampling pass): reset the frame ring.
                try:
                    length = max(1, min(512, int(data.get('length') or 0)))
                    rate = max(0.5, min(60.0, float(data.get('rate') or 8)))
                except Exception:
                    return
                state['anim_seq'] += 1
                state['anim'] = {'length': length, 'rate': rate, 'frames': [0] * length,
                                 'seq': state['anim_seq']}
                self.update(job, preview_frames=[], preview_rate=rate,
                    preview_length=length, preview_seq=state['anim_seq'])
            elif event_type == 'execution_start':
                self.update(job, progress_message='ComfyUI 开始执行')
            elif event_type == 'execution_cached':
                self.update(job, progress_message='加载缓存节点')
        def image_ok(data):
            return data[:2] == b'\xff\xd8' or data[:8] == b'\x89PNG\r\n\x1a\n'
        def handle_binary(raw):
            if len(raw) < 8:
                return
            event_type = int.from_bytes(raw[:4], 'big')
            # VideoHelperSuite animated frame. ComfyUI prefixes its own 4-byte
            # event type to VHS's payload, so the socket frame is:
            # [event=1][1][1][frame index][16-byte pascal node id][JPEG]
            if (event_type == 1 and len(raw) > 34 and raw[32:34] == b'\xff\xd8'
                    and int.from_bytes(raw[8:12], 'big') == 1):
                index = int.from_bytes(raw[12:16], 'big')
                if index >= 4096:
                    return
                anim = state['anim']
                if anim is None:
                    # Header event missed (e.g. reconnect): grow as frames arrive.
                    state['anim_seq'] += 1
                    anim = state['anim'] = {'length': 0, 'rate': 8.0, 'frames': [], 'seq': state['anim_seq']}
                if index >= len(anim['frames']):
                    anim['frames'].extend([0] * (index + 1 - len(anim['frames'])))
                    anim['length'] = len(anim['frames'])
                seq = anim['seq']
                filename = f"{job['id']}-anim-{seq}-{index}.jpg"
                path = Path(self.g['output_path_for'](filename, 'output'))
                temp = path.with_suffix(path.suffix + '.part')
                temp.write_bytes(raw[32:])
                os.replace(temp, path)
                anim['frames'][index] += 1
                now = time.monotonic()
                if now - state['anim_at'] < 0.5:
                    return
                state['anim_at'] = now
                base = self.g['output_url_for'](f"{job['id']}-anim-{seq}-0.jpg", 'output')
                prefix = base[:-len('0.jpg')]
                frames = [f"{prefix}{i}.jpg?v={version}" if version else '' for i, version in enumerate(anim['frames'])]
                self.update(job, preview_frames=frames, preview_rate=anim['rate'],
                    preview_length=anim['length'], preview_seq=seq,
                    preview_url=f"{prefix}{index}.jpg", preview_updated_at=time.time())
                return
            if event_type == 1:
                image_type = int.from_bytes(raw[4:8], 'big')
                image_bytes = raw[8:]
                extension = 'png' if image_type == 2 else 'jpg'
            elif event_type == 4:
                metadata_end = 8 + int.from_bytes(raw[4:8], 'big')
                try:
                    metadata = json.loads(raw[8:metadata_end].decode('utf-8'))
                except Exception:
                    metadata = {}
                if not own(metadata.get('prompt_id')):
                    return
                image_bytes = raw[metadata_end:]
                extension = 'png' if 'png' in str(metadata.get('image_type') or '').lower() else 'jpg'
            else:
                return
            if not image_bytes or not image_ok(image_bytes):
                # Never publish bytes that are not a real image.
                return
            now = time.monotonic()
            # Previews use their own throttle: ComfyUI sends progress and the
            # preview frame back-to-back, so a shared throttle dropped every frame.
            if now - state['preview_at'] < 0.4:
                return
            state['preview_at'] = now
            filename = f"{job['id']}-preview.{extension}"
            path = Path(self.g['output_path_for'](filename, 'output'))
            temp = path.with_suffix(path.suffix + '.part')
            temp.write_bytes(image_bytes)
            os.replace(temp, path)
            self.update(job, preview_url=self.g['output_url_for'](filename, 'output'),
                preview_updated_at=time.time())
        delay = 1.0
        try:
            while job.get('status') not in final:
                backend = str(job.get('backend') or '').strip()
                client_id = str(job.get('comfy_client_id') or (job.get('payload') or {}).get('client_id') or '').strip()
                if not backend or not client_id:
                    if job.get('upstream_task_id'):
                        ready.set()
                        return
                    await asyncio.sleep(0.1)
                    continue
                uri = f"ws://{backend}/ws?clientId={urllib.parse.quote(client_id, safe='')}"
                try:
                    # proxy=None: websockets>=15 otherwise honours the Windows
                    # system proxy and never reaches the local ComfyUI.
                    async with connect(uri, open_timeout=5, ping_interval=20, max_size=None, proxy=None) as websocket:
                        ready.set()
                        delay = 1.0
                        while job.get('status') not in final:
                            try:
                                message = await asyncio.wait_for(websocket.recv(), timeout=5)
                            except asyncio.TimeoutError:
                                continue
                            if isinstance(message, str):
                                try:
                                    event = json.loads(message)
                                except Exception:
                                    continue
                                if isinstance(event, dict):
                                    handle_text(event)
                            else:
                                handle_binary(bytes(message))
                except asyncio.CancelledError:
                    raise
                except Exception:
                    ready.set()
                    await asyncio.sleep(delay)
                    delay = min(delay * 2, 10.0)
        except asyncio.CancelledError:
            raise
        finally:
            ready.set()
    async def run(self, job):
        progress_task = None
        if job['kind']=='comfy' and job['status'] not in ('succeeded','failed','dismissed','unknown'):
            self.watcher_event(job['id']).clear()
            progress_task = asyncio.create_task(self.watch_comfy_progress(job))
        try:
            await self.run_inner(job)
        finally:
            if progress_task:
                progress_task.cancel()
                await asyncio.gather(progress_task, return_exceptions=True)
            self.watcher_ready.pop(job['id'], None)
            if job['kind']=='comfy' and job.get('status') in ('succeeded','failed','dismissed'):
                self.remove_anim_frames(job)
    def remove_anim_frames(self, job):
        # Animated preview frames are only useful while sampling.
        try:
            folder = Path(self.g['output_path_for'](job['id']+'-anim-0-0.jpg', 'output')).parent
            for path in folder.glob(job['id']+'-anim-*.jpg*'):
                try:
                    path.unlink()
                except OSError:
                    pass
        except Exception:
            pass
    async def tela_base(self, job=None):
        """Return the loopback H3-tela Studio API. The addon owns process startup."""
        import tela_addon
        base = str((job or {}).get('tela_base_url') or '').strip()
        if base:
            return base
        base, _ = await tela_addon.ensure_api_ready(90)
        if job is not None:
            self.update(job, tela_base_url=base)
        return base

    async def tela_upload_media(self, client, base, media):
        g = self.g
        url = str((media or {}).get('url') or '').strip()
        if not url:
            raise ValueError('H3-tela 参考素材缺少 URL')
        name = str((media or {}).get('name') or '') or Path(urllib.parse.urlsplit(url).path).name or 'canvas-reference'
        name = Path(name).name.replace('\\', '_').replace('/', '_')
        if not Path(name).suffix:
            ext = {'image': '.png', 'video': '.mp4', 'audio': '.wav'}.get(str((media or {}).get('kind') or '').lower(), '.bin')
            name += ext
        content = None
        local = g.get('output_file_from_url', lambda _u: None)(url)
        if local and Path(local).is_file():
            content = await asyncio.to_thread(Path(local).read_bytes)
        elif url.startswith('data:') and ',' in url:
            import base64
            header, encoded = url.split(',', 1)
            content = base64.b64decode(encoded) if ';base64' in header else urllib.parse.unquote_to_bytes(encoded)
        else:
            fetch = g.get('fetch_remote_media_bytes')
            if fetch:
                remote = await asyncio.to_thread(fetch, url, 45, 200 * 1024 * 1024)
                if remote:
                    content = remote[0]
        if not content:
            raise ValueError(f'无法读取画布参考素材：{name}')
        response = await client.post(base + '/api/upload', content=content,
                                     headers={'X-Filename': urllib.parse.quote(name, safe=''),
                                              'Content-Type': 'application/octet-stream'})
        if response.status_code == 401:
            raise RuntimeError('H3-tela Studio 要求访问密码；请先关闭访问密码再从画布调用')
        response.raise_for_status()
        data = response.json()
        path = str(data.get('path') or '').strip()
        if not data.get('ok') or not path:
            raise ValueError(str(data.get('error') or f'H3-tela 上传参考素材失败：{name}'))
        return path

    async def submit_tela(self, job):
        """Submit one local H3 image/video job to the user's H3-tela Studio queue."""
        payload = job.get('payload') or {}
        base = await self.tela_base(job)
        tab = str(payload.get('tab') or ('img' if job['kind'] == 'image' else 't2v'))
        if tab not in ('img', 't2v', 'ref', 'fl'):
            raise ValueError('H3-tela 不支持的任务模式')
        request = dict(payload.get('request') or {})
        profile = dict(payload.get('profile') or {})
        media = [x for x in (payload.get('media') or []) if isinstance(x, dict) and x.get('url')]
        async with httpx.AsyncClient(timeout=httpx.Timeout(connect=30, read=180, write=180, pool=30),
                                     follow_redirects=True, trust_env=False) as client:
            # The tela API accepts local input paths only. Upload references once and replace URLs with
            # the exact paths returned by the Studio's own /api/upload endpoint.
            uploaded = []
            for item in media:
                path = await self.tela_upload_media(client, base, item)
                uploaded.append((item, path))
            if tab == 'img':
                request['refs'] = [path for item, path in uploaded if str(item.get('kind') or 'image') == 'image']
            elif tab == 'fl':
                for item, path in uploaded:
                    role = str(item.get('role') or '')
                    if role == 'first_frame' and not request.get('first_frame'):
                        request['first_frame'] = path
                    elif role == 'last_frame' and not request.get('last_frame'):
                        request['last_frame'] = path
                if not request.get('first_frame') and uploaded:
                    request['first_frame'] = uploaded[0][1]
                if not request.get('first_frame') and not request.get('last_frame'):
                    raise ValueError('H3-tela 首尾帧模式至少需要一张参考图片')
            elif tab == 'ref':
                request['refs'] = [path for _item, path in uploaded]
                if not request['refs']:
                    raise ValueError('H3-tela 参考视频模式至少需要一份参考素材')
            # A checkpoint is mandatory in the native Studio API. Pick a matching H3 model
            # when the canvas setting is blank, never silently send the job to the cloud.
            checkpoint = str(profile.get('checkpoint') or '').strip()
            if not checkpoint:
                cfg_resp = await client.get(base + '/api/config')
                cfg_resp.raise_for_status()
                checkpoints = (cfg_resp.json() or {}).get('checkpoints') or []
                good = [x for x in checkpoints if isinstance(x, dict) and x.get('path') and not x.get('bad')]
                patterns = {'img': ('image_pruned', 'h3-image', 'h3_image'),
                            'ref': ('ref2va_pruned_int8', 'ref2va'),
                            'fl': ('fl2va_pruned_int8', 'fl2va'),
                            't2v': ('fl2va_pruned_int8', 'fl2va')}
                tokens = patterns[tab]
                chosen = next((x for x in good if any(t in (str(x.get('name') or '') + ' ' + str(x.get('path') or '')).lower() for t in tokens)), None)
                if chosen is None and tab == 'img':
                    chosen = next((x for x in good if 'image' in (str(x.get('name') or '') + ' ' + str(x.get('path') or '')).lower()), None)
                if chosen is None:
                    raise ValueError('H3-tela 模型目录里没有适用于当前任务的 H3 主模型，请先在 Studio 中放入并扫描模型')
                checkpoint = str(chosen['path'])
                profile['checkpoint'] = checkpoint
            if not Path(checkpoint).is_file():
                raise ValueError('H3-tela 主模型文件不存在：' + Path(checkpoint).name)
            body = {'tab': tab, 'request': request,
                    'profile': {'checkpoint': checkpoint, 'loras': profile.get('loras') or []}}
            extras = payload.get('extras')
            if isinstance(extras, dict) and extras:
                body['extras'] = extras
            self.update(job, status='submitting', message='正在提交本机 H3-tela', progress_message='正在提交本机 H3-tela')
            try:
                response = await client.post(base + '/api/jobs', json=body)
            except NOT_SENT_ERRORS:
                self.update(job, status='queued', message=SUBMIT_RETRY_MESSAGE)
                raise NotSent()
            except Exception:
                # The request may have reached the local Studio. Never blindly replay a render.
                self.update(job, status='unknown', message='H3-tela 提交响应中断，任务是否已入队待确认；请先查看 H3-tela Studio 的任务队列，勿重复生成')
                raise Submitted()
            if response.status_code == 401:
                self.update(job, status='failed', message='H3-tela Studio 要求访问密码；请先关闭访问密码再从画布调用')
                raise Submitted()
            if 400 <= response.status_code < 500:
                self.update(job, status='failed', message='H3-tela 拒绝任务：' + response.text[:300])
                raise Submitted()
            if response.status_code >= 500:
                self.update(job, status='unknown', message='H3-tela 返回服务器错误，任务可能已入队；请检查 Studio 队列后再接回任务 ID，不要重复生成')
                raise Submitted()
            try:
                data = response.json()
            except Exception:
                self.update(job, status='unknown', message='H3-tela 已收到请求但返回内容无法识别；请检查 Studio 队列后接回任务 ID，不要重复生成')
                raise Submitted()
            ident = str(data.get('id') or '').strip()
            if not data.get('ok') or not ident:
                self.update(job, status='failed', message=str(data.get('error') or 'H3-tela 未返回任务 ID')[:300])
                raise Submitted()
            self.update(job, upstream_task_id=ident, tela_tab=tab, tela_checkpoint=checkpoint,
                        status='running', progress=0.0, message='已提交本机 H3-tela，等待执行')
        raise Submitted()

    async def poll_tela(self, job):
        base = await self.tela_base(job)
        ident = str(job.get('upstream_task_id') or '')
        async with httpx.AsyncClient(timeout=30, follow_redirects=True, trust_env=False) as client:
            status_response = await client.get(base + '/api/status')
            if status_response.status_code == 401:
                self.update(job, status='unknown', message='H3-tela Studio 访问认证失效，无法继续查询任务')
                return
            status_response.raise_for_status()
            status = status_response.json()
            history_response = await client.get(base + '/api/history')
            history_response.raise_for_status()
            history = history_response.json()
            items = history.get('items') if isinstance(history, dict) else []
            record = next((x for x in (items or []) if isinstance(x, dict) and str(x.get('id')) == ident), None)
            current = status.get('current') if isinstance(status, dict) else None
            queue = status.get('queue') if isinstance(status, dict) else []
            if record:
                state = str(record.get('status') or '').lower()
                if state in ('failed', 'error'):
                    self.update(job, status='failed', message=str(record.get('error') or 'H3-tela 生成失败')[:500])
                    return
                if state in ('cancelled', 'canceled'):
                    self.update(job, status='dismissed', message='H3-tela 任务已取消')
                    return
                if state in ('done', 'succeeded', 'completed'):
                    source = str(record.get('out') or '').strip()
                    if not source or not Path(source).is_file():
                        self.update(job, status='failed', message='H3-tela 已完成，但找不到生成文件：' + (Path(source).name if source else 'out 为空'))
                        return
                    source_path = Path(source).resolve()
                    try:
                        import tela_addon
                        package_root = Path(tela_addon.HOST.root).resolve() if tela_addon.HOST.root else None
                        if package_root and os.path.normcase(os.path.commonpath([str(package_root), str(source_path)])) != os.path.normcase(str(package_root)):
                            raise ValueError('H3-tela 返回的结果路径不在其程序包目录内，已拒绝读取')
                    except ValueError:
                        raise
                    except Exception:
                        pass
                    kind = job['kind']
                    ext = source_path.suffix.lower() or ('.mp4' if kind == 'video' else '.png')
                    filename = job['id'] + ext
                    target = Path(self.g['output_path_for'](filename, 'output'))
                    if not target.exists():
                        temp = target.with_suffix(target.suffix + '.part')
                        await asyncio.to_thread(shutil.copyfile, source_path, temp)
                        if not temp.stat().st_size:
                            raise ValueError('H3-tela 返回了空文件')
                        os.replace(temp, target)
                    url = self.g['output_url_for'](filename, 'output')
                    model = Path(str(job.get('tela_checkpoint') or (job.get('payload') or {}).get('profile', {}).get('checkpoint') or '')).name
                    result = {'images': [url], 'videos': [url] if kind == 'video' else [],
                              'image_items': [{'url': url, 'kind': kind, 'name': filename}],
                              'model': model, 'provider_id': 'tela',
                              'prompt': (job.get('payload') or {}).get('request', {}).get('prompt', ''),
                              'task_id': ident, 'timestamp': time.time(), 'type': 'tela',
                              'durable_job_id': job['id']}
                    self.update(job, status='succeeded', progress=1.0, progress_current=1, progress_total=1,
                                result=result, message='H3-tela 已完成')
                    self.g['save_to_history'](result)
                    return
            if current and str(current.get('id') or '') == ident:
                pct = current.get('tela_pct')
                step = int(job.get('preview_step') or current.get('preview_step') or 0)
                steps = int(job.get('preview_steps') or current.get('preview_steps') or 0)
                progress = (max(0.0, min(0.99, float(pct) / 100.0)) if pct is not None else
                            max(0.0, min(0.99, step / steps)) if step > 0 and steps > 0 else None)
                stage = str(current.get('stage') or '正在生成')
                progress_text = f' · {round(progress * 100)}%' if progress is not None else ''
                if step > 0 and steps > 0:
                    # Studio stage may already be "采样"; avoid repeating the same label.
                    step_text = f' {step}/{steps} 步' if stage.strip().lower() in ('采样', 'sampling') else f' · 采样 {step}/{steps} 步'
                else:
                    step_text = ''
                values = {'status': 'running', 'message': 'H3-tela · ' + stage + step_text + progress_text,
                          # The canvas adds the numeric progress value itself; keep this label free of a duplicate percent.
                          'progress_message': 'H3-tela · ' + stage + step_text}
                if progress is not None: values['progress'] = progress
                if step > 0: values['progress_current'] = step
                if steps > 0: values['progress_total'] = steps
                if job.get('kind') == 'video':
                    # Studio 2.5 already exposes Tela's native sampling-preview MP4.
                    # Pass that video through unchanged; do not transcode it to PNG.
                    preview_seq = int(job.get('tela_preview_seq') or 0)
                    preview_url = base.rstrip('/') + '/api/preview?' + urllib.parse.urlencode(
                        {'id': ident, 'have': str(preview_seq)})
                    try:
                        preview_response = await client.get(preview_url, timeout=25)
                    except Exception:
                        preview_response = None
                    if preview_response is not None and preview_response.status_code == 200:
                        video_bytes = preview_response.content
                        step = int(preview_response.headers.get('x-step') or 0)
                        steps_total = int(preview_response.headers.get('x-steps') or 0)
                        content_type = preview_response.headers.get('content-type', '').lower().split(';', 1)[0].strip()
                        if (step > 0 and step != preview_seq and video_bytes
                                and content_type == 'video/mp4'):
                            filename = job['id'] + '-tela-preview.mp4'
                            target = Path(self.g['output_path_for'](filename, 'output'))
                            temp = target.with_suffix(target.suffix + '.part')
                            target.parent.mkdir(parents=True, exist_ok=True)
                            await asyncio.to_thread(temp.write_bytes, video_bytes)
                            os.replace(temp, target)
                            values.update(preview_url=self.g['output_url_for'](filename, 'output'),
                                          preview_updated_at=time.time(), tela_preview_seq=step)
                            if steps_total > 0:
                                values.update(preview_step=step, preview_steps=steps_total)
                self.update(job, **values)
                return
            queued = next((x for x in (queue or []) if isinstance(x, dict) and str(x.get('id') or '') == ident), None)
            if queued:
                rank = next((i + 1 for i, x in enumerate(queue) if str((x or {}).get('id') or '') == ident), 1)
                self.update(job, status='queued', progress=0.0, message=f'H3-tela 排队中 · 第 {rank} 位')
                return
            missing = int(job.get('tela_missing_checks') or 0) + 1
            self.update(job, tela_missing_checks=missing,
                        status='running' if missing < 8 else 'unknown',
                        message='H3-tela 正在更新任务记录' if missing < 8 else 'H3-tela 当前任务不在队列或历史记录中，请检查 Studio 是否重启或清理过历史；不会自动重复提交')

    async def run_inner(self, job):
        if not job.get('upstream_task_id'):
            if job['status'] != 'queued':return
            # 任务还没发出去时遇到网络问题不算失败：每 15 秒重试一次，联网后自动提交，直到发出去为止（不会重复提交）。
            while True:
                retry=False
                token=_current.set((self,job))
                try:
                    if job['kind']=='comfy':
                        response=await asyncio.to_thread(self.g['generate'],self.g['GenerateRequest'](**job['payload']))
                        if not job.get('upstream_task_id'):raise ValueError((response or {}).get('error') or 'ComfyUI 未返回任务编号')
                    elif (job.get('payload') or {}).get('engine') == 'tela':
                        await self.submit_tela(job)
                    elif job['kind']=='image':
                        payload=self.g['OnlineImageRequest'](**job['payload'])
                        await self.g['build_online_image_result'](payload)
                    else:
                        payload=self.g['CanvasVideoRequest'](**job['payload'])
                        await self.g['generate_feihou_video'](payload,self.g['get_api_provider']('feihou'))
                except (Submitted,ComfySubmitted):pass
                except NotSent:retry=True
                except Exception as exc:
                    if job['status']=='submitting':
                        self.update(job,status='unknown',message='提交时网络中断，不确定 API 站是否收到了任务。可在 API 站「任务记录」里查看：有这条任务就把任务 ID 粘贴过来接回结果；没有就点「重新提交」')
                    elif job['kind']!='comfy' and job['status']=='queued' and network_error(exc):
                        # 还在提交前的准备阶段（如上传参考图）就断网了：任务没有发出，同样等联网后重试。
                        retry=True
                    else:
                        self.update(job,status='failed',message=str(getattr(exc,'detail',None) or exc)[:300])
                finally:_current.reset(token)
                if not retry or job.get('cancel_requested') or job['status']!='queued':break
                self.update(job,status='queued',message=SUBMIT_RETRY_MESSAGE,submit_retries=int(job.get('submit_retries') or 0)+1)
                await asyncio.sleep(15)
                if job.get('cancel_requested') or job['status']!='queued':return
        if not job.get('upstream_task_id') or job['status']=='failed':return
        if True:
            while job['status'] not in ('succeeded','failed','dismissed','unknown'):
                try:
                    if job['kind']=='comfy':await self.poll_comfy(job)
                    elif (job.get('payload') or {}).get('engine') == 'tela':await self.poll_tela(job)
                    else:await self.poll_once(job)
                except asyncio.CancelledError:raise
                except Exception as exc:
                    is_tela = (job.get('payload') or {}).get('engine') == 'tela'
                    if is_tela:
                        self.update(job,status='running',message='H3-tela 状态或预览读取暂时中断，正在重试')
                    else:
                        if isinstance(exc,httpx.HTTPStatusError) and exc.response.status_code in (403,404,410) and job.get('result_url'):
                            self.update(job,result_url='',result_urls=None)
                        self.update(job,status='downloading' if job.get('result_url') else 'waiting',
                            message='结果下载中断，联网后继续下载' if job.get('result_url') else '查询暂时中断，继续查询原任务')
                if job['status'] not in ('succeeded','failed','dismissed'):
                    is_tela = (job.get('payload') or {}).get('engine') == 'tela'
                    await asyncio.sleep(1 if is_tela and job['status'] in ('running','waiting') else 5 if job['status']=='running' else 15)
    async def stream_download(self,job,response,temp,index=0,count=1):
        """边下载边把进度写进任务：「正在下载结果 · 45%」+「已下 1.2 / 2.6 MB」（画布预览窗和影视工坊卡片显示）。"""
        total=int(response.headers.get('content-length') or 0)
        got=0;last=0.0
        head='正在下载结果'+(f' {index+1}/{count}' if count>1 else '')
        mb=lambda n:f'{n/1048576:.1f}'
        def report(force=False):
            nonlocal last
            now=time.monotonic()
            if not force and now-last<0.5:return
            last=now
            if total:
                pct=int(got/total*100)
                msg=f'{head} · {pct}% · 已下 {mb(got)} / {mb(total)} MB'
                prog=(index+got/total)/count
            else:
                msg=f'{head} · 已下 {mb(got)} MB';prog=None
            values={'message':msg,'progress_message':msg}
            if prog is not None and job.get('kind')!='comfy':values['progress']=prog
            try:self.update(job,**values)
            except Exception:pass
        report(True)
        with temp.open('wb') as f:
            async for chunk in response.aiter_bytes():
                f.write(chunk);got+=len(chunk);report()
            f.flush();os.fsync(f.fileno())
        report(True)
    async def poll_once(self,job):
        g=self.g
        async with httpx.AsyncClient(timeout=45, follow_redirects=True) as client:
            if not job.get('result_url') and str(job['payload'].get('model','')).lower().startswith('rh-ai-'):
                # 3.0.0：画布里的 RH AI 应用模型（H3 二阶 V8 / 动作迁移）走 /v1/video/generations，结束时交还排队名额。
                import ai_apps
                r=await client.get(f"{g['FEIHOU_API_BASE']}/v1/video/generations/{job['upstream_task_id']}",headers=g['feihou_api_headers']())
                r.raise_for_status();data=r.json()
                status=ai_apps.normalize_status(ai_apps.find_status(data))
                ticket=job.get('rh_ticket') if not job.get('rh_ticket_done') else ''
                if status=='failed':
                    reason=ai_apps.find_fail_reason(data) or '上游任务失败'
                    self.update(job,status='failed',message=reason[:300],rh_ticket_done=True)
                    await g['finish_rh_canvas_ticket'](ticket,'failed',reason,job['upstream_task_id']);return
                url=ai_apps.find_result_url(data) if status=='completed' else ''
                if not url:
                    self.update(job,status='running',message='生成中');return
                self.update(job,result_url=url,status='downloading',message='生成完成，正在下载',rh_ticket_done=True)
                await g['finish_rh_canvas_ticket'](ticket,'succeeded','',job['upstream_task_id'])
            if not job.get('result_url'):
                route='image/generations' if job['kind']=='image' else 'videos'
                r=await client.get(f"{g['FEIHOU_API_BASE']}/v1/{route}/{job['upstream_task_id']}",headers=g['feihou_api_headers']())
                r.raise_for_status();data=r.json()
                record=next((x for x in g['feihou_image_records'](data) if x.get('status')), {})
                status=str(record.get('status','')).lower()
                if status in ('failed','failure','error','cancelled','canceled'):
                    self.update(job,status='failed',message=str(record.get('fail_reason') or record.get('error') or '上游任务失败')[:300]);return
                if status not in ('success','succeeded','completed'):
                    self.update(job,status='running',message='生成中');return
                url=g['feihou_image_result_url'](data) if job['kind']=='image' else str((record.get('metadata') or {}).get('url') or record.get('video_url') or record.get('result_url') or '')
                if not url:raise ValueError('结果链接尚未返回')
                # 3.7.0 一次返回多个结果的模型（图层拆分 content.image_urls 从下到上、镜头切分 content.video_urls）：全部下载，按原顺序放进结果
                many=multi_result_urls(g,data,job)
                self.update(job,result_url=many[0] if many else url,result_urls=many or None,status='downloading',message='生成完成，正在下载')
            # A stable filename makes crash recovery repeat downloads, never generation.
            ext='.mp4' if job['kind']=='video' else '.png'
            sources=job.get('result_urls') or [job['result_url']]
            urls=[]
            for index,source in enumerate(sources):
                # 单个结果沿用原来的文件名；多个结果（图层 / 镜头片段）按顺序编号
                filename=job['id']+ext if len(sources)==1 else f"{job['id']}_{index}{ext}"
                path=Path(g['output_path_for'](filename,'output'))
                if not path.exists():
                    temp=path.with_suffix(path.suffix+'.part')
                    async with client.stream('GET',source) as response:
                        response.raise_for_status()
                        ctype=response.headers.get('content-type','').lower()
                        if 'text/html' in ctype or 'application/json' in ctype:raise ValueError('无效媒体响应')
                        await self.stream_download(job,response,temp,index,len(sources))
                    if not temp.stat().st_size:raise ValueError('空结果')
                    os.replace(temp,path)
                urls.append(g['output_url_for'](filename,'output'))
            url=urls[0]
            result={'images':urls, 'videos':urls if job['kind']=='video' else [],
                'image_items':[{'url':u,'kind':job['kind']} for u in urls], 'model':job['payload']['model'],
                'provider_id':'feihou','prompt':job['payload'].get('prompt',''),
                'task_id':job['upstream_task_id'],'timestamp':time.time(),'type':'online',
                'durable_job_id':job['id']}
            self.update(job,status='succeeded',message='已完成',result=result)
            g['save_to_history'](result)
    async def poll_comfy(self,job):
        if job.get('cancel_requested'):
            return
        g=self.g;base='http://'+job['backend'];ident=job['upstream_task_id']
        async with httpx.AsyncClient(timeout=45) as client:
            history=job.get('comfy_history')
            if not history:
                r=await client.get(base+'/history/'+ident);r.raise_for_status();history=r.json().get(ident)
                if not history:
                    q=await client.get(base+'/queue');q.raise_for_status();queue=q.json()
                    present=any(len(row)>1 and str(row[1])==ident for row in queue.get('queue_running',[])+queue.get('queue_pending',[]))
                    missing=0 if present else job.get('missing_checks',0)+1
                    self.update(job,missing_checks=missing,status='unknown' if missing>=3 else 'running',message='ComfyUI 已无此任务，可能服务重启或队列被清空；不会自动重新提交' if missing>=3 else 'ComfyUI 排队或执行中');return
                status=history.get('status',{})
                if status.get('status_str')=='error':self.update(job,status='failed',message=str(status.get('messages') or 'ComfyUI 执行失败')[:600]);return
                self.update(job,comfy_history=history,status='downloading',message='正在收集 ComfyUI 输出')
            results=job.get('downloaded_items',[])
            candidates=[]
            for nid,out in history.get('outputs',{}).items():
                for key,item in g['collect_comfy_file_items'](out):candidates.append((nid,key,item,g['comfy_output_kind'](item)))
                for text,name in g['comfy_text_values_from_output'](out):candidates.append((nid,'text',{'text':text,'filename':name},'text'))
            # 有正式保存的输出时，不再收集 save_output=false 的临时预览（如 H3 不保存的一采视频）。
            if any(k!='text' and str(it.get('type') or 'output')=='output' for _,k,it,_k in candidates):
                candidates=[c for c in candidates if c[1]=='text' or str(c[2].get('type') or 'output')!='temp']
            for index,(nid,key,item,kind) in enumerate(candidates):
                if index<len(results):continue
                ext='.txt' if kind=='text' else g['comfy_output_extension'](item)
                filename=f"{job['id']}_{index}{ext}";path=Path(g['output_path_for'](filename,'output'))
                if not path.exists():
                    temp=path.with_suffix(path.suffix+'.part')
                    if kind=='text':temp.write_text(str(item['text']),'utf-8')
                    else:
                        async with client.stream('GET',base+'/view',params={k:item.get(k,'output' if k=='type' else '') for k in ('filename','subfolder','type')}) as response:
                            response.raise_for_status()
                            await self.stream_download(job,response,temp,index,len(candidates))
                    os.replace(temp,path)
                results.append({'url':g['output_url_for'](filename,'output'),'kind':kind,'node_id':str(nid),'name':item.get('filename',filename),'output_key':key})
                self.update(job,downloaded_items=results)
            if not results:self.update(job,status='failed',message='工作流执行结束，但没有图片、视频、音频或文本输出');return
            result={'image_items':results,'images':[x['url'] for x in results], 'videos':[x['url'] for x in results if x['kind']=='video'],'audios':[x['url'] for x in results if x['kind']=='audio'],'texts':[x['url'] for x in results if x['kind']=='text'],'timestamp':time.time(),'type':'comfy','task_id':ident,'durable_job_id':job['id']}
            self.update(job,status='succeeded',progress=1.0,progress_current=1,progress_total=1,result=result,message='已完成');g['save_to_history'](result)

    async def cancel(self, job):
        """Stop a durable job and, for local ComfyUI, its exact upstream prompt."""
        upstream = str(job.get('upstream_task_id') or '').strip()
        had_upstream = bool(upstream)
        if job.get('kind') != 'comfy':
            if job.get('status') in ('succeeded', 'failed', 'dismissed', 'unknown'):
                return job
            if (job.get('payload') or {}).get('engine') == 'tela' and upstream:
                try:
                    base = await self.tela_base(job)
                    async with httpx.AsyncClient(timeout=10, trust_env=False) as client:
                        response = await client.post(base + '/api/jobs/cancel', json={'id': upstream})
                    response.raise_for_status()
                    data = response.json()
                    if data.get('ok'):
                        self.update(job, cancel_requested=True, status='dismissed', message='已向本机 H3-tela 发送取消请求')
                    else:
                        self.update(job, detached=True, message=str(data.get('error') or 'H3-tela 未确认取消，任务仍会继续并保留结果'))
                except Exception as exc:
                    self.update(job, detached=True, message='未能确认 H3-tela 取消状态；任务完成后仍会保留结果：' + str(exc)[:180])
                return job
            # 3.4.0：在线任务（含 RH 应用排队）取消时——还没提交的真正撤出（交还排队名额、不扣费）；
            # 已提交或正在提交的上游停不下来，继续跑完，结果由画布放进节点的生成历史，不再丢弃。
            if had_upstream or job.get('status') != 'queued':
                self.update(job, detached=True)
                return job
            self.update(job, cancel_requested=True, status='dismissed', message='已取消（任务还没提交，不扣费）')
            worker = self.workers.get(job['id'])
            if worker and not worker.done() and worker is not asyncio.current_task():
                worker.cancel()
                await asyncio.gather(worker, return_exceptions=True)
            return job
        self.update(job, cancel_requested=True, status='dismissed',
                    message='正在取消 ComfyUI 任务' if job.get('kind') == 'comfy' else '已取消任务')
        upstream_cancelled = False
        if job.get('kind') == 'comfy' and upstream:
            backend = str(job.get('backend') or '').strip()
            if backend:
                if not re.match(r'^https?://', backend, re.I):
                    backend = 'http://' + backend
                url = backend.rstrip('/') + '/api/jobs/' + urllib.parse.quote(upstream, safe='') + '/cancel'
                try:
                    async with httpx.AsyncClient(timeout=10, follow_redirects=True) as client:
                        response = await client.post(url, json={})
                    if response.is_success:
                        payload = response.json()
                        upstream_cancelled = bool(payload.get('cancelled')) if isinstance(payload, dict) else False
                except Exception:
                    upstream_cancelled = False
        self.update(job, status='dismissed',
                    message='已取消 ComfyUI 任务' if upstream_cancelled or not had_upstream
                    else '已取消本地任务，ComfyUI 未确认上游状态')
        worker = self.workers.get(job['id'])
        # During /prompt submission, let the worker receive the prompt id so
        # comfy_submit can cancel that exact id. Once an id exists, stopping
        # the worker also ends its polling and websocket watcher.
        if had_upstream and worker and not worker.done() and worker is not asyncio.current_task():
            worker.cancel()
            await asyncio.gather(worker, return_exceptions=True)
        return job

    # ---------- 待确认任务：到 API 站「我的任务记录」（/api/task/self）里自动找回，或确认根本没提交 ----------
    # 任务记录里有 task_id、submit_time，request_data 里有原始模型名和提示词（图片、视频任务都在）。
    # 需要账号身份（登录会话或系统访问令牌）；被拒绝时返回 None，保持「填 ID / 重新提交」的手动方式。
    async def fetch_my_tasks(self, start, end):
        g = self.g
        request, lock, state = g.get('_feihou_auth_request'), g.get('FEIHOU_AUTH_LOCK'), g.get('FEIHOU_AUTH_STATE')
        if not request or lock is None or state is None:
            return None
        with lock:
            cookies = dict(state.get('cookies') or {})
            headers = dict(state.get('headers') or {})
        if not cookies and not headers:
            return None
        tasks = []
        for page in range(1, 4):
            response, _ = await request('GET', '/api/task/self', cookies=cookies, headers=headers,
                                        params={'p': page, 'page_size': 100, 'start_timestamp': int(start), 'end_timestamp': int(end)})
            if response.status_code >= 400:
                return None
            data = response.json()
            if not isinstance(data, dict) or data.get('success') is False:
                return None
            body = data.get('data')
            items = body.get('items') if isinstance(body, dict) else body
            if not isinstance(items, list):
                return None
            tasks.extend(x for x in items if isinstance(x, dict))
            total = body.get('total') if isinstance(body, dict) else None
            if len(items) < 100 or (isinstance(total, int) and len(tasks) >= total):
                return tasks, True
        return tasks, False   # 太多，没能拿全：只用于找回，不用于判定「没提交」

    def match_tasks(self, job, tasks):
        payload = job.get('payload') or {}
        model = str(payload.get('model') or '')
        prompt = ' '.join(str(payload.get('prompt') or '').split())
        lo = float(job.get('created_at') or 0) - 120
        hi = float(job.get('updated_at') or time.time()) + 600
        used = {j.get('upstream_task_id') for j in self.jobs.values() if j is not job and j.get('upstream_task_id')}
        found = []
        for task in tasks:
            tid = str(task.get('task_id') or '')
            if not tid or tid in used:
                continue
            submitted = float(task.get('submit_time') or task.get('created_at') or 0)
            if not lo <= submitted <= hi:
                continue
            try:
                req = json.loads(task.get('request_data') or '{}')
            except (TypeError, ValueError):
                req = {}
            props = task.get('properties') if isinstance(task.get('properties'), dict) else {}
            task_model = str((req.get('model') if isinstance(req, dict) else '') or props.get('origin_model_name') or '')
            if model and task_model and task_model != model:
                continue
            task_prompt = ' '.join(str((req.get('prompt') if isinstance(req, dict) else '') or '').split())
            found.append((task, bool(prompt and task_prompt and task_prompt == prompt)))
        exact = [t for t, same in found if same]
        return exact or [t for t, _ in found]

    async def resolve_unknown_once(self):
        now = time.time()
        pending = [j for j in list(self.jobs.values()) if j.get('status') == 'unknown' and j.get('kind') in ('image', 'video') and (j.get('payload') or {}).get('engine') != 'tela'
                   and not j.get('acknowledged') and not j.get('upstream_task_id') and now - float(j.get('created_at') or now) < 3 * 86400]
        if not pending:
            return
        got = await self.fetch_my_tasks(min(float(j.get('created_at') or now) for j in pending) - 300, now + 60)
        if got is None:
            return
        tasks, complete = got
        for job in pending:
            if job.get('status') != 'unknown':
                continue
            found = self.match_tasks(job, tasks)
            if len(found) == 1:
                self.update(job, upstream_task_id=str(found[0]['task_id']), status='running', auto_resolved=True,
                            message='已在 API 站任务记录里找到这次提交，正在取回结果')
                self.start(job)
            elif not found and complete and now - float(job.get('updated_at') or now) >= 180 and int(job.get('auto_resubmitted') or 0) < 3:
                # 任务记录完整、过了 3 分钟仍然没有：API 站没收到这次提交（没有任务就没有扣费），自动重新提交。
                self.update(job, status='queued', upstream_task_id='', cancel_requested=False,
                            auto_resubmitted=int(job.get('auto_resubmitted') or 0) + 1,
                            message='API 站没有收到这次提交（未扣费），已自动重新提交')
                self.start(job)
            elif len(found) > 1:
                ids = '、'.join(str(t.get('task_id')) for t in found[:3])
                message = f'API 站任务记录里有 {len(found)} 条可能是这次提交：{ids}。请确认后把正确的任务 ID 粘贴过来接回结果'
                if job.get('message') != message:
                    self.update(job, message=message)

    async def resolve_unknown_loop(self):
        while True:
            try:
                await self.resolve_unknown_once()
            except Exception as exc:
                print(f'待确认任务自动查找失败：{exc}')
            await asyncio.sleep(60)

    def create(self, body):
        ident=str(body.get('id',''))
        if not re.fullmatch(r'job_[a-f0-9]{32}',ident):raise HTTPException(400,'任务编号不合法')
        old=self.jobs.get(ident)
        if old:
            if any(old.get(k)!=body.get(k) for k in ('kind','canvas_id','node_id','payload')):raise HTTPException(409,'同一任务编号不能用于不同请求')
            return old
        kind=body.get('kind');payload=body.get('payload') or {}
        is_tela = payload.get('engine') == 'tela'
        if kind not in ('image','video','comfy') or (kind!='comfy' and not is_tela and payload.get('provider_id')!='feihou'):raise HTTPException(400,'任务类型不支持')
        if kind=='image' and not is_tela and int(payload.get('n',1))!=1:raise HTTPException(400,'每个任务只提交一次生成')
        if is_tela:
            if kind not in ('image', 'video'):raise HTTPException(400,'H3-tela 只支持图片或视频任务')
            if not isinstance(payload.get('request'), dict) or not str(payload['request'].get('prompt') or '').strip():raise HTTPException(400,'H3-tela 提示词不能为空')
            if not isinstance(payload.get('profile'), dict):raise HTTPException(400,'H3-tela 缺少模型配置')
        else:
            cls=self.g['GenerateRequest'] if kind=='comfy' else self.g['OnlineImageRequest'] if kind=='image' else self.g['CanvasVideoRequest']
            cls(**payload)
        job={k:body.get(k) for k in ('id','kind','canvas_id','node_id','node_snapshot','payload')}
        job.update(status='queued',created_at=time.time(),upstream_task_id='',message='等待提交',result=None,acknowledged=False,cancel_requested=False)
        self.update(job);self.jobs[ident]=job
        return job

def create_router(g):
    store=JobStore(g);router=APIRouter(prefix='/api/durable')
    @router.on_event('startup')
    async def startup():
        # 3.4.0：客户端重启时，RH 应用任务还在会员队列里排队（没提交到 RH）的一律取消排队并交还名额；
        # 已经提交、正在生成的照常接着查结果。
        released=[]
        for job in store.jobs.values():
            if (job.get('status')=='queued' and not job.get('upstream_task_id') and not job.get('acknowledged')
                    and str((job.get('payload') or {}).get('model','')).lower().startswith('rh-ai-')):
                store.update(job,status='failed',cancel_requested=True,message='客户端重启，已取消排队（任务还没提交，不扣费），需要的话重新点生成')
                if job.get('rh_queue_ticket'):released.append(job['rh_queue_ticket'])
        async def release():
            for ticket in released:
                try:await g['finish_rh_canvas_ticket'](ticket,'cancelled','客户端重启，取消排队','')
                except Exception:pass
        if released:asyncio.create_task(release())
        for job in store.jobs.values():store.start(job)
        asyncio.create_task(store.resolve_unknown_loop())
    @router.post('/tasks')
    async def create(body:dict):
        job=store.create(body);store.start(job);return job
    @router.get('/tasks')
    async def listing(canvas_id:str):
        return {'tasks':[j for j in store.jobs.values() if j.get('canvas_id')==canvas_id and not j.get('acknowledged')]}
    @router.get('/tasks/{ident}')
    async def get(ident:str):
        job=store.jobs.get(ident)
        if not job:raise HTTPException(404,'任务未找到')
        store.start(job);return job
    @router.post('/tasks/{ident}/ack')
    async def ack(ident:str):
        job=store.jobs.get(ident)
        if not job:raise HTTPException(404,'任务未找到')
        store.update(job,acknowledged=True);return {'ok':True}
    @router.post('/tasks/{ident}/cancel')
    async def cancel(ident:str):
        job=store.jobs.get(ident)
        if not job:raise HTTPException(404,'任务未找到')
        return await store.cancel(job)
    @router.post('/tasks/{ident}/bind')
    async def bind(ident:str,body:dict):
        job=store.jobs.get(ident);task_id=str(body.get('task_id','')).strip()
        if not job or job['status']!='unknown':raise HTTPException(409,'仅待确认任务可以补填任务 ID')
        if not re.fullmatch(r'[A-Za-z0-9_.:-]{1,180}',task_id):raise HTTPException(400,'任务 ID 不合法')
        store.update(job,upstream_task_id=task_id,status='running',message='正在查询原任务');store.start(job);return job
    @router.get('/seedance-draft')
    async def seedance_draft(url:str=''):
        # 3.2.0：画布里的视频是不是 Seedance 2.5 样片（文件名就是持久任务编号）。是的话返回样片任务 ID 和对应的成片模型，
        # 视频「AI 工具」据此显示「样片转成片」。样片 7 天内有效，只认本机提交、已完成的样片任务。
        m=re.search(r'(job_[a-f0-9]{32})\.mp4',str(url or ''))
        job=store.jobs.get(m.group(1)) if m else None
        if not job or job.get('kind')!='video' or job.get('status')!='succeeded':return {'draft':False}
        payload=job.get('payload') or {};model=str(payload.get('model') or '').lower()
        if not payload.get('draft') or not model.startswith(('seedance-2.5-standard','seedance-2.5-global-standard')) or model.endswith('-draft-to-video'):
            return {'draft':False}
        created=float(job.get('created_at') or 0);expires=created+7*86400
        final='seedance-2.5-global-standard-draft-to-video' if 'global' in model else 'seedance-2.5-standard-draft-to-video'
        return {'draft':True,'task_id':job.get('upstream_task_id') or '','final_model':final,'source_model':payload.get('model'),
                'prompt':payload.get('prompt',''),'duration':payload.get('duration'),'aspect_ratio':payload.get('aspect_ratio'),
                'created_at':created,'expires_at':expires,'expired':time.time()>expires}
    @router.get('/lookup-check')
    async def lookup_check():
        # 自检：画布当前的 API 站登录身份能否读取「我的任务记录」（只返回能否读取和最近一小时的条数，不返回任务内容）。
        now=time.time()
        try:got=await store.fetch_my_tasks(now-3600,now+60)
        except Exception as exc:return {'ok':False,'message':str(exc)[:200]}
        if got is None:return {'ok':False,'message':'API 站拒绝了查询（当前登录身份不能读取任务记录），待确认的任务仍需手动处理'}
        return {'ok':True,'recent_tasks':len(got[0]),'message':'可以读取任务记录，待确认的任务会自动查找'}
    @router.post('/tasks/{ident}/resubmit')
    async def resubmit(ident:str):
        # 待确认的任务：用户在 API 站确认没有这条任务（也没扣费）后，重新提交一次。
        job=store.jobs.get(ident)
        if not job or job['status']!='unknown':raise HTTPException(409,'仅待确认任务可以重新提交')
        store.update(job,status='queued',upstream_task_id='',message='等待重新提交',cancel_requested=False,acknowledged=False)
        store.start(job);return job
    return router
