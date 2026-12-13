# 商品图标注 · Windows x64

在 Codex 对话里标注商品图，提交局部修图或整图修改，查看并下载同一单的成图。

## 交给 Codex 安装

在 Windows 的 Codex 桌面端打开一个**本机**对话，把下面这段发给它：

> 请读取 https://github.com/qshanx/product-image-annotation-windows 的 README，在这台 Windows 电脑上按「交给 Codex 安装」实际安装「商品图标注」。如果已经装过旧版，请迁移到 GitHub 更新源并保留已有修图记录。完成后告诉我安装结果和怎样打开正式画布。

### Windows Codex 执行步骤

1. 确认当前执行环境是原生 Windows x64 PowerShell，并运行 `git --version`。首次安装没有 Git 时，安装器会自动使用包内插件。需要自动更新时安装 Git for Windows 后重新运行。 [Git for Windows](https://git-scm.com/install/windows)
2. 从本仓库的最新发布下载 `Product-Image-Annotation-Windows-x64.zip` 到临时目录。用 `Get-FileHash -Algorithm SHA256` 和 GitHub 发布资产的 `digest` 核对，再用 `Expand-Archive` 完整解压。 [最新发布](https://github.com/qshanx/product-image-annotation-windows/releases/latest) · [发布元数据](https://api.github.com/repos/qshanx/product-image-annotation-windows/releases/latest)
3. 在解压后含有 `Connect-Codex-GitHub-Updates.cmd` 的目录里，运行以下命令。安装脚本会定位现有 Codex，按需接入本仓库的更新源，并保留旧修图记录。运行期间保留旧解压目录。

   ```powershell
   & .\bin\node.exe .\install\migrate.cjs
   ```

4. 检查退出码为 0，且出现版本和 enabled。看到 `Local install complete` 表示本地安装，看到 `GitHub update source connected` 表示已接入更新。报告安装结果并请用户退出重开 Codex，让当前安装用的对话正常结束。重开后选 `@商品图标注` 并发送「打开画布」。导图后看到「发送给 Codex」或「整图发送」，即可开始修图；遇到异常时记录具体报错。

## 下载与安装

适用于 Intel 或 AMD 的 64 位 Windows。打开并登录 Windows 版 Codex。首次安装无需 Git，自动更新需要 Git for Windows。下载安装包和接收插件更新无需登录 GitHub。 [Git for Windows](https://git-scm.com/install/windows)

1. 关闭 Codex。旧版用户保留原安装包解压目录和原 Codex 对话。
2. 下载 `Product-Image-Annotation-Windows-x64.zip`，完整解压，双击 `Connect-Codex-GitHub-Updates.cmd`。 [GitHub 最新发布页](https://github.com/qshanx/product-image-annotation-windows/releases/latest)
3. 看到 `enabled` 和安装完成提示后重开 Codex。在对话里选 `@商品图标注`，发送「打开画布」。导图后，正式画布显示「发送给 Codex」或「整图发送」。

图片和修图记录保存在本机。迁移后可在原对话打开画布，点击「修图记录」。

## 后续更新

已安装 Git 时，安装脚本把插件接到本仓库的 `main`。Codex 启动时会后台检查更新。需要手动检查时，运行 `codex plugin marketplace upgrade product-image-preview`。

本地安装保存在当前用户的 LocalAppData 中，可以移走解压目录。已接入 Git 的电脑会保留原更新源。没有 Git 时，请装好 Git 再更新这类电脑。

## 画布使用

拖图后，直接写要求可改整图。局部修改可框选、涂选或用箭头指向，写好后点右上角发送。漏填时点「填写第几处」即可定位。想要所有选区都遵循同一句要求，收起批注后填「共用要求」。在原对话重新打开画布可查看修图记录。请勿直接打开本地 HTML 预览。
