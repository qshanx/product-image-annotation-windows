# 商品图标注 · Windows x64

在 Codex 对话里标注商品图，提交局部修图或整图修改，查看并下载同一单的成图。

## 下载与安装

适用于 Intel 或 AMD 的 64 位 Windows。打开并登录 Windows 版 Codex，再安装 Git for Windows。下载安装包和接收插件更新无需登录 GitHub。 [Git for Windows](https://git-scm.com/install/windows)

1. 关闭 Codex。旧版用户保留原安装包解压目录和原 Codex 对话。
2. 下载 `Product-Image-Annotation-Windows-x64.zip`，完整解压，双击 `Connect-Codex-GitHub-Updates.cmd`。 [GitHub 最新发布页](https://github.com/qshanx/product-image-annotation-windows/releases/latest)
3. 看到 `GitHub update source connected` 后重开 Codex。在对话里选 `@商品图标注`，发送「打开画布」。导图后，正式画布显示「发送给 Codex」或「整图发送」。

图片和修图记录保存在本机。迁移后可在原对话打开画布，点击「修图记录」。

## 后续更新

安装脚本把插件接到本仓库的 `main`。Codex 启动时会后台检查更新。需要手动检查时，运行 `codex plugin marketplace upgrade product-image-preview`。
