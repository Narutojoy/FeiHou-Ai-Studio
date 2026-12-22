# FeiHou 3.9.0 — H3-tela 采样预览不进入资产库补丁 v1

基于 3.9.0 完整包的 `app/unified_assets.py`，仅增加 H3-tela 采样预览 MP4 的排除规则。

## 修复内容

- 排除文件名：`job_<32位十六进制任务ID>-tela-preview.mp4`
- 资产库原有 `prune()` 会在下一次同步时清理已误登记的同类预览条目。
- 正式成片 `job_<32位任务ID>.mp4` 不匹配排除规则，仍正常入库。
- 不删除磁盘上的预览 MP4，只从资产库索引中排除。

## 安装

1. 备份当前花果山安装目录中的 `app/unified_assets.py`。
2. 用本补丁中的 `app/unified_assets.py` 覆盖同一路径。
3. 重启花果山，打开资产库触发同步。

只替换这一个文件。不要整目录覆盖。

## 影响范围

不修改 `durable_generation.py`、前端预览代码、H3-tela Studio 2.5 或 Tela 0.5.25。
