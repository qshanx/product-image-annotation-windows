# 商品图标注 · Windows x64

在 Codex 里拖入商品图、圈出要改的位置，发送批注后在同一单查看并下载终稿。

## 首次安装或从旧版迁移

1. 请先打开并登录 Windows 版 Codex。下载 [Windows x64 安装包](https://github.com/qshanx/product-image-annotation-windows/releases/latest/download/Product-Image-Annotation-Windows-x64.zip)，完整解压。旧版用户先保留原来的目录和对话。
2. 双击 `Connect-Codex-GitHub-Updates.cmd`。安装器会复用可用的 Git。没有 Git 时会下载并校验官方精简版 MinGit，放在当前用户的 LocalAppData 中，把它的 cmd 目录追加到该用户的 Path。无需单独安装 Git 或登录 GitHub。
3. 看到 **GitHub update source connected** 后，完全退出再打开 Codex。在本机对话里选 `@商品图标注`，发送「打开画布」。以前的修图记录可在原对话找回。

已接入此 GitHub 更新源且 Git 工作正常的用户无需重装。启动时 Codex 会在后台检查本仓库 main 分支，下载更新需要网络和时间。已打开的旧画布可关闭再打开。离线时不能获取新版本。

如果安装时网络中断，请检查能否访问 GitHub 及其下载服务，恢复后再运行同一安装器。只有出现连接成功提示才说明已接入自动更新。若之前仅看到 Local install complete，请用这次发布的新安装器迁移一次。

## 在画布里查看更新

首次打开或恢复旧画布都会核对更新来源。点击左上角版本号可以手动检查，后台自动检查成功后十分钟内不会重复刷新。连接失败时可立即重试，当前修图不受影响。

只有核实为本地安装才显示「请 Codex 开启自动更新」。点击后在当前对话查看处理结果，完成后再检查更新。遇到其他来源、插件停用或无法确定来源时，保留原设置。发送请求本身不代表迁移成功。

左上角的绿点表示草稿状态。版本旁出现 ↑ 表示已有更高版本，点击版本号查看当前服务和更新提示。已打开的画布会保留本单，请先确认草稿已保存，再重新打开画布核对。若版本没有变化，请退出后重新打开 Codex。无需重复发送修图要求。

## 交给 Codex 安装

在 Windows 电脑上打开 Codex 本机对话，把下面的话发给它。

> 请按 https://github.com/qshanx/product-image-annotation-windows 的 README 为我安装或迁移「商品图标注」并接入自动更新。允许安装器在缺少 Git 时为当前用户配置官方 MinGit。保留已有修图记录，核实更新源和启用状态。

### Windows Codex 执行步骤

1. 在 Windows x64 本机 PowerShell 中，从[最新发布](https://github.com/qshanx/product-image-annotation-windows/releases/latest)下载 `Product-Image-Annotation-Windows-x64.zip` 到临时目录，用 `Get-FileHash -Algorithm SHA256` 和 [GitHub 发布资产 digest](https://api.github.com/repos/qshanx/product-image-annotation-windows/releases/latest) 核对，再用 `Expand-Archive` 完整解压。
2. 在含有 `Connect-Codex-GitHub-Updates.cmd` 的目录里运行以下命令。保留旧解压目录直到迁移成功。

   ```powershell
   & .\bin\node.exe .\install\migrate.cjs
   ```

3. 检查退出码为 0，输出含版本号、`(git), enabled` 和 `GitHub update source connected`。报告结果，让用户在本次对话完成后退出并重开 Codex。失败时保留错误内容，勿把本地安装报告为已接入更新。

## 画布使用

拖入商品图后，直接写要求可改整图。局部修改时，框住目标、松手输入要求，点击输入框旁的「发送」或按 Ctrl + Enter。普通回车换行。需要多处修改时，可分别标注，最后只发一次。用「保护」圈住必须保留的细节。

在同一对话重新打开画布，找回已保存的草稿和修图记录。收到图片后先核对聊天结论、细节和张数，再下载。多款图片请逐款核对对话附件，画布只保留一张终稿。请使用 Codex 中的插件画布，本地 HTML 预览无法发送。

「常用提示词」里的四个内置项都能编辑、保存和恢复默认。自建项仍可新增、编辑、删除。只在本机保存文字，选用后还可修改本次输入。

修完一张后，先复制下一张商品图。点「新修一张」，看到空白画布就按 Ctrl + V，无需再点击画布。也可以拖入或点选图片。上一张的要求和参考图不会带过来，终稿仍在「修图记录」里。

画布空白时粘贴图片会导入主图。已有主图时，按 Ctrl + V 粘贴复制的图片或截图，或点输入框内的「参考图」多选文件，一单最多 4 张。点缩略图可预览、填写用途、换图或移除。网页链接不能替代图片，复制不到图片时可用截图。参考图会随草稿和原单保留。

已有商品主图时，可以把 SVG、PDF、AI 或 PSD 拖进画布，或从「参考图」选择、更换。每份设计稿最多 32 MB。多页文件先选一页。AI 需要勾选「创建 PDF 兼容文件」，PSD 需要保留可读的合成图。设计稿只在本机转换，模型接收的是所选内容的 PNG 图像，原文件不变。含外链的 SVG 请先转为独立路径或 PNG。

选「智能场景」后可以直接标注，也可先写局部批注再选场景。填好每处修改要求，点「场景＋批注」一次提交。要保留原像素时使用「保护」。打开质检并点部件，可放大查看原图和终稿。生成位置有偏移时，可拖动到对应位置再切换对照。

商品主图每张最多 32 MB，支持 PNG、JPG、WebP、BMP、AVIF 和 GIF（首帧），依赖画布解码能力。超出传输或像素限制时会转换工作副本，原文件不变。大图适屏显示时会标明预览，点「查看细节」再读取原尺寸 PNG。

需要处理平面图案时，在空白画布点「LOGO 转矢量」，可选择统一全图同色、撤销和保存 SVG、PDF 或 EPS。这个入口单独限制为 8 MB 以内的 PNG、JPG 或 WebP，最多 400 万像素。

矢量预览可直接点「用作参考图」，会保留当前配色。画布空白时再选一张商品主图即可。保存后可直接「打开所在文件夹」「打开文件」或「复制路径」。同名文件自动编号，定位到本次保存的那份。

点「下载终稿」将 PNG 保存到下载文件夹，同名文件自动编号。保存后可直接打开图片或文件夹。用旁边的箭头选择「另存为」可指定位置。同一单可反复下载，无需重新生图。

## 安装范围

仅使用当前 Windows 用户权限。MinGit 来源为 [Git for Windows 官方发行版](https://github.com/git-for-windows/git/releases/tag/v2.56.1.windows.2)，压缩包在解压前核对固定 SHA-256。安装目录为 `%LOCALAPPDATA%\ProductImageAnnotation\tools\MinGit-2.56.1.2`。只追加当前用户的 Path，不改系统 Path。已注册其他 Git 仓库时会保留并提示冲突。插件自动更新不包含 MinGit 本身。

## 双端发布前检查

用两个系统的同版源码核对业务文件。运行 `python3 check-parity.py --pair 另一端仓库路径` 后，两端的画布、服务、技能、插件版本和 MCP 配置必须一致，只有启动程序区分 node 与 node.exe。安装器、打包运行时与原生依赖由各自在本机验证。两边确认一致时命令才会写入相同的 `paired-release.json`。先查看并提交这份校验清单，再由各自的检查运行 `python3 check-parity.py`。清单不能替代两端实际操作验收。
