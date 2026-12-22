# FeiHou 3.9.0 — H3-tela Pika 5+1 v13 live-preview patch

基于 v12 增量制作；v12 保持不变。配套目标固定为 **H3-tela Studio 2.5 + Tela 0.5.25**，不升级、不替换、不修改 Tela 引擎。

## 本版新增

1. **Studio 视频任务继续使用原生异步接口**：仅对视频任务调用 `POST /v1/videos`；图片任务仍使用原来的同步接口。
2. **兼容 Studio 2.5 采样预览接口**：Studio 2.5 原有 `GET /api/preview?id={studio_job_id}&have={step}` 返回 MP4。本补丁使用新增的 `format=png` 参数，让 Studio 通过其现有 FFmpeg 将当前采样片段提取为 PNG；原有不带参数的 MP4 预览和桌面 UI 不变。
3. **Durable 任务桥接**：花果山每秒读取 Studio 任务状态，并以已处理的采样步数作为 `have`；只有收到新步数的 PNG 才保存到花果山自己的输出目录，再通过现有 `preview_url` 字段送给画布。
4. **制作包分镜显示实时画面**：H3-tela 分镜子节点复用现有采样预览区域、进度文字和进度条；不会改变分镜提示词、镜头参数或结果历史。
5. **保留旧路径**：Studio 的图片任务及原有生成流程不变；v12 的模型路由、Pika Flex K6 / 5+1、Latent 二采与故事板逻辑不改。

## 需要同时更新

- H3-tela Studio：在你现有的 Studio 2.5 安装目录中，仅应用本补丁附带的 `apply-studio-2.5-preview.ps1`。不要替换整个 `webui/server.py`，也不要下载或覆盖整个 Studio 包。
- FeiHou：将本目录文件覆盖到 FeiHou 3.9.0 对应路径。

本目录是 v12 的增量补丁，只包含本版新增/修改文件：
- `app/durable_generation.py`
- `app/static/js/canvas-pack-nodes.js`
- `apply-studio-2.5-preview.ps1`（只修改 Studio 2.5 的预览适配层，自动备份原文件）

## 注意

- 固定使用 Studio 2.5 自带的 **Tela 0.5.25**。不需要另行下载 Tela，不需要替换引擎，也不需要修改 Tela 源码或补丁。
- Studio 启动 Tela 时沿用 2.5 原有的服务级 `--preview on` 设置；不向 `/v1/videos` HTTP JSON 传递 `preview` 字段。
- 预览仍由同一个 Tela 视频任务产生；Studio 只把当前 MP4 采样片段转换成 PNG，不会重复生成。
- Studio 与 FeiHou 之间沿用本机 HTTP 接口，不要求 WireGuard、HTTPS 或反向代理。
- 这是源码补丁，尚需在 Windows 机器上用实际 H3 模型完成一次生成验证，才能确认 GPU 端预览帧率和显示效果。

## 安装

1. 先备份现有 FeiHou 文件。
2. 确认已经应用 v12 补丁；v13 是 v12 的增量补丁，不是完整替代包。
3. 先关闭 Studio。用 PowerShell 设置 Studio 安装目录和脚本完整路径，先执行检查模式，再正式应用：
   ```powershell
   $Studio = "你的 H3-tela Studio 2.5 安装目录"
   $Script = "apply-studio-2.5-preview.ps1 的完整路径"
   powershell -ExecutionPolicy Bypass -File $Script -StudioRoot $Studio -Check
   if ($LASTEXITCODE -ne 0) { throw "Studio 2.5 补丁不匹配，停止操作" }
   powershell -ExecutionPolicy Bypass -File $Script -StudioRoot $Studio
   ```
   脚本只修改 `webui/server.py`，并自动保留 `server.py.pre-v13.bak`；如果检查不通过，停止，不要强行覆盖。
4. 重新启动 Studio 2.5，在设置中启用采样预览；确认仍然是原来的 Tela 0.5.25。
5. 将本目录两个 `app` 文件覆盖到 FeiHou 3.9.0 对应目录。
6. 强制刷新花果山画布页面；新建或重新生成一个 H3-tela 视频分镜任务即可测试采样预览。
