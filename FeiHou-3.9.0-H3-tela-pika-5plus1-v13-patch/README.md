# FeiHou 3.9.0 — H3-tela Pika 5+1 v13 live-preview patch

基于 v12 增量制作；v12 保持不变。目标环境固定为 **H3-tela Studio 2.5 + Tela 0.5.25**。

## 本版预览修复

1. FeiHou 后端直接读取 Studio 2.5 原生 `/api/preview?id=...&have=...` MP4，不再把采样预览转成 PNG。
2. 制作包分镜节点和普通 H3 无限画布节点都使用原生 HTML `video` 显示 Tela MP4 采样预览。
3. 无限画布重绘时复用当前 video 元素；新采样步骤到达时更新视频源。
4. **补齐 durable job → 无限画布节点的标记桥接**：durable job 的 `tela_preview_seq` 只有在 Studio 原生 MP4 到达后才写入；桥接脚本据此设置 `node.telaCanvasPreview`，让主画布进入 video 渲染分支。
5. 普通 H3 图片预览和原有 ComfyUI 动画帧仍沿用原有显示逻辑。

## 完整 v13 补丁文件

- `app/durable_generation.py`
- `app/static/js/canvas-pack-nodes.js`
- `app/static/js/smart-canvas.js`
- `app/static/js/tela-preview-bridge.js`（新增）
- `app/static/smart-canvas.html`（新增桥接脚本引用并更新缓存版本）

这是 v12 的增量补丁，不是完整安装包。只覆盖以上五个文件，不要整目录覆盖。

如果此前已经按 v13 替换过前三个文件，本次只需再替换以下两个文件：
- `app/static/js/tela-preview-bridge.js`
- `app/static/smart-canvas.html`

## Studio / Tela

**不需要修改 H3-tela Studio。** 保留当前 Studio 2.5 原版 `webui-2.5/server.py`，不需要 Studio-side patch。

**不要升级、替换、编译或修改 Tela 0.5.25。**

## 安装

1. 备份本次需要替换的 FeiHou 文件。
2. 按上面的路径覆盖对应文件，不要整目录覆盖。
3. 重启花果山，重新打开无限画布并按 Ctrl+F5 强制刷新。
4. 新建一次 H3-tela 视频生成任务，观察采样预览是否随步骤播放。

## 验证状态

- MP4 请求已由用户在 Windows Network 面板确认返回 `200 video/mp4`，并可在新标签页直接播放。
- 新增桥接脚本已做 JavaScript 语法检查；HTML 中已将其放在 `durable-canvas.js` 之后加载。
- Windows 端到端画布显示仍待用户实测。
