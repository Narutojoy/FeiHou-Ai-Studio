# FeiHou 3.9.0 — H3-tela Pika 5+1 v13 live-preview patch

基于 v12 增量制作；v12 保持不变。此补丁需要配套应用 H3-tela Studio 的实时预览更新分支。

## 本版新增

1. **Studio 视频任务启用 Tela 原生异步接口**：仅对视频任务调用 `POST /v1/videos`，预览由 Studio 启动 Tela 时的服务级 `--preview auto` 控制，不向 HTTP JSON 传递非法的 `preview` 字段；H3 图片任务仍使用原来的同步接口。
2. **Studio 采集最新采样 PNG**：轮询 `GET /v1/videos/{id}`，发现新帧时读取 `GET /v1/videos/{id}/preview`，并把当前帧通过 Studio 的 `/api/jobs/{id}/preview` 提供给画布。
3. **Durable 任务桥接**：花果山每秒读取 Studio 任务状态；只在预览序号变化时下载新 PNG，存入花果山自己的输出目录，并通过现有 `preview_url` 字段送给画布。
4. **制作包分镜显示实时画面**：H3-tela 分镜子节点复用现有采样预览区域、进度文字和进度条；不会改变分镜提示词、镜头参数或结果历史。
5. **保留旧路径**：Studio 的图片任务、旧版 Tela 引擎仍走原有 `POST /render`；v12 的模型路由、Pika Flex K6 / 5+1、Latent 二采与故事板逻辑不改。

## 需要同时更新

- H3-tela Studio：应用 `Narutojoy/H3-tela-Studio` 的 `feature/live-preview-canvas` 分支改动（`webui/server.py`）。
- FeiHou：将本目录文件覆盖到 FeiHou 3.9.0 对应路径。

本目录是 v12 的增量补丁，只包含本版新增/修改文件：
- `app/durable_generation.py`
- `app/static/js/canvas-pack-nodes.js`

## 注意

- Studio 启动 Tela 时仅在本机回环地址监听（`127.0.0.1`），并为异步 API 开启本地参考文件读取权限；0.5.22+ 使用服务级 `--preview auto` 开启实时采样预览；不会要求 WireGuard、HTTPS 或反向代理。
- 实时预览是 Tela 返回的最新采样 PNG，不是完整视频流；画布会随新采样帧更新。
- 预览采集与最终视频下载仍由同一个 Tela 任务完成，不会为了预览重复生成。
- 需要 Tela 0.5+ 的 `/v1/videos` 异步视频 API；其中实时采样预览需要 Tela 0.5.22 或更新版本（TAEH3 live preview）。Tela 0.5.20/0.5.21 仍可正常生成视频，但不启用采样预览。
- 这是源码补丁，尚需在你的 Windows 机器上用实际 H3 模型完成一次生成验证后，才能确认 GPU 端预览模式和采样频率表现。

## 安装

1. 先备份现有 FeiHou 文件。
2. 确认已经应用 v12 补丁；v13 是 v12 的增量补丁，不是完整替代包。
3. 先安装配套的 H3-tela Studio 更新，再把本目录两个 app 文件覆盖到 FeiHou 3.9.0 安装目录。
4. 强制刷新花果山画布页面；新建或重新生成一个 H3-tela 分镜任务即可看到采样预览。
