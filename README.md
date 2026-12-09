# 商品图标注 · Windows x64

Codex 本机插件。用商品图画布提交整图修改或带选区的批注，在原对话查看、继续和下载。

## 接入 GitHub 更新

适用于 Intel 或 AMD 的 64 位 Windows。先打开并登录 Windows 版 Codex。电脑需要有 Git for Windows，且 Git 已登录有权读取本私有仓库的 GitHub 账号。

1. 保留旧安装包解压后的文件夹和原 Codex 对话。关闭 Codex。
2. 完整解压迁移包，双击 `Connect-Codex-GitHub-Updates.cmd`。
3. 看到 GitHub 更新源已连接的提示后，重新打开 Codex。回原来的对话，打开「商品图标注」并查看「修图记录」。

脚本会先检查 GitHub 的读取权限，然后把官方 Codex 插件源从本地目录切到 GitHub 的 `main`。插件 ID 仍为 `product-image-annotation@product-image-preview`。图片和修图记录保存在使用者电脑。切换失败时，脚本会尝试恢复旧本地源。

## 后续更新

Codex 启动时会后台检查已配置的 Git 插件源。收进新版后可从新对话打开画布，或重开 Codex 后回原对话查看旧记录。也可运行 `codex plugin marketplace upgrade product-image-preview` 检查更新。

在对话里输入 `@` 并选择「商品图标注」，同一条消息发送「打开画布」。导入图片后，正式画布会显示「发送给 Codex」或「整图发送」。
