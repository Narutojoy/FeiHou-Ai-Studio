# FeiHou 3.9.0 — H3-tela Pika 5+1 v12 patch

基于 v11 创建；v11 保持不变。

## v12 修复

1. **修正 H3-tela 视频任务路由**：全能参考模式下，即使只有图片也提交 `tab=ref`；只有显式首尾帧模式（或关闭多模态）才提交 `tab=fl`。
2. **阻止错误模型静默回退**：明确选中的 checkpoint 与任务类型不匹配时直接报错，不再静默切换到另一个默认模型，避免界面选 Ref2VA、任务却误发 FL2VA。
3. **模型分类标识**：制作包分镜节点明确显示 H3-tela Ref2VA（全能参考）、FL2VA（首尾帧）；本地 ComfyUI H3 Turbo V2 标为 Ref2V / Remix 0.7。

## 保持不变

- v7 故事板提示词与宫格拆分逻辑。
- Pika Flex K6、5+1 二采、Latent 放大、长视频窗口化逻辑。
- v11 其余 Python 与 HTML 文件。

## SSD 路径说明

此补丁保证任务提交的模型类型与所选 checkpoint 一致，但实际是否从 SSD 加载，仍取决于 H3-tela Studio 返回的 checkpoint 绝对路径。部署后需要确认 Ref2VA 的路径确实位于 SSD；如果路径本身指向 HDD，代码不能替用户搬移模型文件。

## 安装

先备份原文件，再将本目录文件覆盖到对应 FeiHou 3.9.0 安装目录。覆盖后强制刷新页面。
