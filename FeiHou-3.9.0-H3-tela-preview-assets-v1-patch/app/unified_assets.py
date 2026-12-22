"""One non-destructive, content-deduplicated index over existing local assets."""
import hashlib
import json
import mimetypes
import re
import threading
import time
import uuid
from pathlib import Path
from urllib.parse import quote

from fastapi import APIRouter, File, HTTPException, UploadFile
from fastapi.responses import FileResponse
from local_features import atomic_json

EXTENSIONS = {
    'image': {'.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif', '.tif', '.tiff'},
    'video': {'.mp4', '.webm', '.mov', '.mkv', '.avi'},
    'audio': {'.mp3', '.wav', '.flac', '.ogg', '.m4a', '.aac'},
    'document': {'.txt', '.md', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.csv', '.json', '.zip', '.yaml', '.yml', '.html'}}

# ComfyUI 采样时的进度帧 / 预览图，以及 H3-tela 原生采样预览 MP4：不是资产。
# H3-tela 预览文件名为 job_<32位任务ID>-tela-preview.mp4；正式成片 job_<ID>.mp4 不匹配此规则。
PREVIEW_FRAME = re.compile(r'^job_[0-9a-f]{32}-(?:anim-\d+-\d+\.jpe?g|preview\.(?:jpe?g|png|webp)|tela-preview\.mp4)$', re.I)

def read_json(path, fallback):
    try:
        return json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return fallback

def asset_kind(path):
    ext = Path(path).suffix.lower()
    if ext == '.json':
        data = read_json(path, None)
        if isinstance(data, dict) and data and all(isinstance(v, dict) and v.get('class_type') and isinstance(v.get('inputs'), dict) for v in data.values()):
            return 'workflow'
    return next((k for k, exts in EXTENSIONS.items() if ext in exts), '')

class AssetStore:
    def __init__(self, g):
        self.g = g
        self.path = Path(g['DATA_DIR']) / 'unified_assets.json'
        self.lock = threading.RLock()
        self.last_sync = 0
        self.data = read_json(self.path, {'version': 1, 'items': {}, 'removed': [], 'fingerprints': {}})
        # 只有内容变了才写盘：索引可能有几 MB，原来每 15 秒无条件重写一次。
        self.dirty = False

    def save(self):
        atomic_json(self.path, self.data)
        self.dirty = False

    def save_if_dirty(self):
        if self.dirty:
            self.save()

    def prune(self):
        """去掉文件已不存在、也没有生成记录 / 标签的条目，以及失效的指纹缓存。"""
        items = self.data['items']
        for asset_id, item in list(items.items()):
            aliases = item.get('aliases') or [{'path': item.get('path', '')}]
            frame = PREVIEW_FRAME.match(Path(item.get('path', '')).name)
            if frame or (not item.get('provenance') and not item.get('tags')
                         and not any(a.get('path') and Path(a['path']).is_file() for a in aliases)):
                del items[asset_id]
                self.dirty = True
        fingerprints = self.data['fingerprints']
        for key in list(fingerprints):
            if PREVIEW_FRAME.match(Path(key).name) or not Path(key).is_file():
                del fingerprints[key]
                self.dirty = True

    def register(self, path, source, url='', name='', tags=(), metadata=None, workflow_name='', restore=False):
        path = Path(path).resolve()
        if not path.is_file() or path.is_symlink():
            return None
        if PREVIEW_FRAME.match(path.name):
            return None
        kind = asset_kind(path)
        if not kind:
            return None
        if not url and not workflow_name:
            for root_key, prefix in [('OUTPUT_OUTPUT_DIR', '/api/storage-files/generated/'),
                                     ('OUTPUT_INPUT_DIR', '/api/storage-files/upload/'),
                                     ('LOCAL_UPLOAD_DIR', '/api/storage-files/local/'),
                                     ('ASSET_LIBRARY_DIR', '/assets/library/')]:
                try:
                    url = prefix + quote(path.relative_to(Path(self.g[root_key]).resolve()).as_posix())
                    break
                except ValueError:
                    continue
        key = str(path)
        stat = path.stat()
        stamp = [stat.st_size, stat.st_mtime_ns]
        cached = self.data['fingerprints'].get(key)
        if cached and cached['stamp'] == stamp:
            digest = cached['sha']
        else:
            h = hashlib.sha256()
            with path.open('rb') as f:
                for chunk in iter(lambda: f.read(1024 * 1024), b''):
                    h.update(chunk)
            digest = h.hexdigest()
            self.data['fingerprints'][key] = {'stamp': stamp, 'sha': digest}
            self.dirty = True
        # Workflow configs may differ even when graphs share the same bytes.
        identity = digest if not workflow_name else digest + ':' + workflow_name
        asset_id = hashlib.sha256(identity.encode()).hexdigest()[:32]
        if asset_id in self.data['removed']:
            if not restore:
                return None
            self.data['removed'].remove(asset_id)
            self.dirty = True
        if asset_id not in self.data['items']:
            self.dirty = True
        item = self.data['items'].setdefault(asset_id, {
            'id': asset_id, 'name': name or path.name, 'kind': kind, 'path': key,
            'url': url or f'/api/assets/{asset_id}/file', 'created_at': stat.st_mtime,
            'size': stat.st_size, 'sources': [], 'tags': [], 'aliases': [], 'provenance': []})
        if source not in item['sources']:
            item['sources'].append(source)
            self.dirty = True
        for tag in tags:
            if tag and tag not in item['tags']:
                item['tags'].append(tag)
                self.dirty = True
        alias = {'path': key, 'url': url}
        if alias not in item['aliases']:
            item['aliases'].append(alias)
            self.dirty = True
        if name and item['name'] == Path(item['path']).name and item['name'] != name:
            item['name'] = name
            self.dirty = True
        if workflow_name and item.get('workflow_name') != workflow_name:
            item['workflow_name'] = workflow_name
            self.dirty = True
        if metadata:
            meta = {k: metadata[k] for k in ('prompt', 'model', 'timestamp', 'canvasTitle', 'job_id', 'gen_params') if metadata.get(k) is not None}
            if meta and meta not in item['provenance']:
                item['provenance'].append(meta)
                item['provenance'] = item['provenance'][-100:]
                self.dirty = True
        return item

    def from_url(self, value, source, tags=(), metadata=None):
        value = {'url': value} if isinstance(value, str) else value
        if not isinstance(value, dict):
            return
        try:
            path = self.g['output_file_from_url'](value.get('url', ''))
            if path:
                self.register(path, source, value.get('url', ''), value.get('name', ''), tags, metadata)
        except (OSError, ValueError, HTTPException):
            pass

    def history(self, record):
        if not isinstance(record, dict):
            return
        for key in ('image_items', 'items', 'images', 'videos', 'audios', 'texts', 'files', 'outputs', 'results'):
            values = record.get(key, [])
            if not isinstance(values, list):
                continue
            for item in values:
                self.from_url(item, 'generated', metadata=record)
        for key in ('url', 'image_url', 'video_url', 'audio_url'):
            if record.get(key):
                self.from_url(record[key], 'generated', metadata=record)

    def record_history(self, record):
        with self.lock:
            self.history(record)
            self.save_if_dirty()

    def sync(self, force=False):
        with self.lock:
            if not force and time.monotonic() - self.last_sync < 15:
                return
            old = read_json(self.g['ASSET_LIBRARY_PATH'], {})
            libraries = old.get('libraries') or [{'categories': old.get('categories', [])}]
            for lib in libraries:
                for cat in lib.get('categories', []):
                    for item in cat.get('items', []):
                        self.from_url(item, 'legacy', [cat.get('name', ''), lib.get('name', '')])
            for record in read_json(self.g['HISTORY_FILE'], []):
                self.history(record)
            for canvas_path in (Path(self.g['DATA_DIR']) / 'canvases').glob('*.json'):
                canvas = read_json(canvas_path, {})
                if not isinstance(canvas, dict):
                    continue
                for log in canvas.get('logs', []):
                    self.history({**log, 'canvasTitle': canvas.get('title', '')})
                for node in canvas.get('nodes', []):
                    for item in node.get('images', []):
                        self.from_url(item, 'canvas')
            roots = [('OUTPUT_OUTPUT_DIR', 'generated'), ('OUTPUT_INPUT_DIR', 'uploaded'),
                     ('LOCAL_UPLOAD_DIR', 'uploaded'), ('ASSET_LIBRARY_DIR', 'legacy')]
            visited = set()
            for key, source in roots:
                root = Path(self.g[key])
                if str(root.resolve()) in visited:
                    continue
                visited.add(str(root.resolve()))
                for path in root.rglob('*'):
                    if any(s.startswith('.') or s == 'media_previews' for s in path.relative_to(root).parts):
                        continue
                    if path.is_file():
                        self.register(path, source)
            custom = Path(self.g['WORKFLOW_DIR']) / self.g['CUSTOM_WORKFLOW_FOLDER']
            for path in custom.glob('*.json'):
                if not asset_kind(path) == 'workflow':
                    continue
                name = self.g['CUSTOM_WORKFLOW_FOLDER'] + '/' + path.name
                config = read_json(self.g['workflow_config_path'](name), {})
                self.register(path, 'workflow', name=config.get('title', path.stem), workflow_name=name)
            self.prune()
            self.save_if_dirty()
            self.last_sync = time.monotonic()

    def public_items(self):
        result = []
        for item in self.data['items'].values():
            if item['id'] in self.data['removed']:
                continue
            if not any(Path(a['path']).is_file() for a in item['aliases']):
                continue
            result.append({k: v for k, v in item.items() if k not in ('path', 'aliases')})
        return sorted(result, key=lambda x: x['created_at'], reverse=True)

def create_router(g):
    store = AssetStore(g)
    g['unified_asset_store'] = store
    router = APIRouter(prefix='/api/assets')

    @router.get('')
    def listing(refresh: bool = False):
        store.sync(force=refresh)
        with store.lock:
            return {'items': store.public_items()}

    @router.post('/upload')
    def upload(files: list[UploadFile] = File(...)):
        items = []
        folder = Path(g['LOCAL_UPLOAD_DIR'])
        folder.mkdir(parents=True, exist_ok=True)
        with store.lock:
            for file in files:
                filename = Path((file.filename or 'file').replace('\\', '/')).name
                ext = Path(filename).suffix.lower()
                if not any(ext in exts for exts in EXTENSIONS.values()):
                    raise HTTPException(400, f'不支持的文件类型：{ext}')
                path = folder / (uuid.uuid4().hex + ext)
                try:
                    with path.open('wb') as out:
                        for chunk in iter(lambda: file.file.read(1024 * 1024), b''):
                            out.write(chunk)
                    item = store.register(path, 'uploaded', name=filename, restore=True)
                    if item:
                        items.append({k: v for k, v in item.items() if k not in ('path', 'aliases')})
                    store.save()
                except Exception:
                    path.unlink(missing_ok=True)
                    raise
        return {'items': items}

    @router.post('/register')
    def register(body: dict):
        # gen_params：画布记录的生成参数（提示词、模型、尺寸、分辨率……），存进资产的 provenance，取回画布时恢复。
        # auto=True 是画布生成完成后自动收录：用户从资产库移除过的不再加回来。
        gen_params = body.get('gen_params') if isinstance(body.get('gen_params'), dict) else None
        if gen_params and len(json.dumps(gen_params, ensure_ascii=False)) > 40000:
            gen_params = None
        metadata = None
        if gen_params:
            settings = gen_params.get('settings') if isinstance(gen_params.get('settings'), dict) else {}
            metadata = {'gen_params': gen_params, 'prompt': str(gen_params.get('prompt') or '')[:4000],
                        'model': str((settings.get('videoModel') if settings.get('apiKind') == 'video' else settings.get('model')) or ''),
                        'timestamp': time.time()}
        auto = bool(body.get('auto'))
        source = 'generated' if body.get('source') == 'generated' else 'canvas'
        with store.lock:
            path = g['output_file_from_url'](body.get('url', ''))
            if not path:
                if auto:
                    return {'ok': False}
                raise HTTPException(400, '请先将媒体保存到本地后加入资产库')
            item = store.register(path, source, body.get('url', ''), body.get('name', ''), metadata=metadata, restore=not auto)
            if not item:
                if auto:
                    return {'ok': False}
                raise HTTPException(400, '不支持的资产类型')
            store.save()
            return {'ok': True}

    @router.get('/{asset_id}/file')
    def asset_file(asset_id: str, download: bool = False):
        with store.lock:
            item = store.data['items'].get(asset_id)
            if not item:
                raise HTTPException(404, '资产不存在')
            path = next((a['path'] for a in item['aliases'] if Path(a['path']).is_file()), None)
            if not path:
                raise HTTPException(404, '源文件已被移走')
            mime = mimetypes.guess_type(path)[0] or 'application/octet-stream'
            # Documents are downloaded, never executed under the application's origin.
            attachment = download or item['kind'] in ('document', 'workflow')
            return FileResponse(path, media_type=mime, filename=item['name'] if attachment else None,
                                headers={'X-Content-Type-Options': 'nosniff'})

    @router.delete('/{asset_id}')
    def remove(asset_id: str):
        with store.lock:
            item = store.data['items'].get(asset_id)
            if item and asset_id not in store.data['removed']:
                store.data['removed'].append(asset_id)
            store.save()
        return {'ok': True, 'message': '已从资产库移除，原文件和画布引用保留'}

    return router
