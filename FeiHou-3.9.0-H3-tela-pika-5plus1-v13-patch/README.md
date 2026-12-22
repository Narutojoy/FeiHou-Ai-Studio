# FeiHou 3.9.0 — H3-tela Pika 5+1 v13 live-preview patch

基于 v12 增量制作；v12 保持不变。目标环境固定为 **H3-tela Studio 2.5 + Tela 0.5.25**。

## 本版预览修复

1. FeiHou 后端直接读取 Studio 2.5 原生 `/api/preview?id=...&have=...` MP4，不再把采样预览转成 PNG。
2. 制作包分镜节点和普通 H3 无限画布节点都使用原生 HTML `video` 显示 Tela MP4 采样预览。
3. 无限画布重绘时复用当前 video 元素；新采样步骤到达时更新视频源，避免把 MP4 当作图片，也避免普通画布重绘后视频停留在旧帧。
4. 非 Tela 的 H3 图片预览和原有动画帧仍沿用图片显示逻辑。

## 本版需要覆盖的 FeiHou 文件

- `app/durable_generation.py`
- `app/static/js/canvas-pack-nodes.js`
- `app/static/js/smart-canvas.js`

这是 v12 的增量补丁，不是完整安装包。只覆盖以上三个文件，不要整目录覆盖。

## Studio / Tela

**不需要修改 H3-tela Studio。** 保留你当前 Studio 2.5 原版 `webui-2.5/server.py`，不要运行旧的 Studio 预览适配脚本，也不要替换 Studio 文件。

**不要升级、替换、编译或修改 Tela 0.5.25。**

## 安装

1. 备份 FeiHou 当前上述三个文件。
2. 将本目录中的三个文件覆盖到 FeiHou 3.9.0 对应路径。
3. 重启花果山，重新打开无限画布并按 Ctrl+F5 强制刷新。
4. 新建一次 H3-tela 视频生成任务，观察采样预览是否随步骤播放。

Windows 端到端显示尚未在你的机器上实测；本补丁已按当前仓库 3.9.0 画布渲染代码修正实际显示路径。
