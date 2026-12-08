# DeepSeek Harness 的 DocWen 插件

[English](README.md)

在 Harness Web 中将历史回复导出为 Word，把文档的指定章节放入对话草稿，或用本机 DocWen 处理文件。处理完成后，可以回到同一会话下载文件。

## 安装

DSH 安装插件时会调用 `pnpm`，请将其加入宿主的 PATH。此 DSH 版本的源码锁定 `pnpm@11.28.5`。

DocWen DSH `0.1.1` 支持 DeepSeek Harness Web `0.2.3-alpha.2` 和 `0.2.3-alpha.3`，需搭配本地 DocWen Machine v2 CLI。Harness 宿主与 DocWen 进程须使用同一套本机文件系统。将 CLI 加入宿主的 PATH，或在启动 Harness 前把 `DOCWEN_DSH_EXECUTABLE` 设为可执行文件的绝对路径。通过源码安装的 CLI 通常叫 `docwen`。

从 [GitHub 发布页](https://github.com/ZHYX91/docwen-dsh/releases) 的 `0.1.1` 公开预览条目下载 `zhyx91-docwen-dsh-0.1.1.tgz` 和 `SHA256SUMS`，并核对摘要。此条目出现前，可以[从源码构建归档](#从源码构建和验证)，或安装已审查的固定提交。此前的 `0.1.0` 归档仅支持 Harness Web `0.2.3-alpha.2`。建议使用 DocWen `0.24.1` 或更新版本，以取得更新后的 PDF 版面处理和分发许可说明。

在下载归档的目录中运行：

```sh
dsh plugin --profile web add ./zhyx91-docwen-dsh-0.1.1.tgz
dsh web
```

Windows 的默认程序名是 `DocWenCLI.exe`，其他系统是 `DocWenCLI`。在 Harness 中运行 `/docwen capabilities`，即可查看这台电脑能执行哪些操作。

## 第一次把回复导出为 Word

1. 打开一条已完成的助手回复，选择 **导出 Word…**。展开 **源 Markdown 和引用图片** 可以查看要导出的正文和图片。推理内容、工具调用和未完成的回复不会导出。
2. 按需选择模板和校对规则，再选择 **导出 Word**。回复中引用的会话图片和工作区位图会嵌入文档。如果缺图，先按提示补上图片，再重新导出。
3. 出现 **已完成** 后，点击旁边的文件名下载 Word。关闭窗口后，仍可在这条会话的 **DocWen** 面板中找到 **已保存的结果**；无需重新向模型提问。

## 合编回复或导入文档

- 要把多条回复合成一份 Word，逐条打开导出窗口，勾选 **加入 DocWen 会话面板的合编列表**，然后到 **DocWen** 面板排序并导出。
- 要将 Word 导入为 Markdown，在面板中选择本机、工作区、会话附件或已有结果中的 DOCX。选择 **下载完整结果（ZIP）**，解压后 Markdown 才能按原相对路径找到图片。也可以预览一个章节，选择 **将所选章节加入草稿**。这只会把该章节的 Markdown 文本加入草稿。导出的图片文件在 ZIP 里。导入文件不会自动把正文发送给模型；何时发送草稿由你决定。
- 在 **已保存的结果** 中可以单独下载文件、下载整组结果或移除结果。

若 Core 提供这些选项，工作台导入 Word 时会预选单独保存图片文件和标准 Markdown 图片链接，两项均可在导入前调整。

面板改变宽度或重新打开时，尚未填完的页码、数值和其他数组参数会保留在当前会话中。请先改正提示有误的输入，再执行操作；调整面板大小不会清空草稿或验证提示。要使用 DocWen 默认数值，请完全清空对应的可选输入框；空格和 `2e` 等未完成输入仍会提示无效。单独按上、下方向键可按参数范围调整数值。

## 文件处理

先选择文件，面板再按本机 DocWen 公布的能力展示匹配操作。模板、编号方案、优化方式和参数均来自本机 Core。

若**刷新**后原先选中的模板、编号方案或选项不再可用，字段会保留原选择并标为**已选项不可用**。先恢复资源并刷新，或明确选择可用值／**使用 DocWen 默认设置**，再导出或开始处理；不可用的选择不会自动改成默认值。

| 类型 | 可用功能举例 |
|---|---|
| 转换与提取 | Word、表格转 Markdown，Markdown 转 Word 或表格，Markdown 表格或工作表转 CSV，HTML／ENEX 导入，版式文档或 TIFF 内容提取 |
| 校对与编号 | Markdown 校对报告、标题编号；Core 公布 `validate.docx` 时，也可生成保留已有批注的 Word 校对副本 |
| 渲染、OCR 与优化 | PDF 转页图、支持格式的 OCR、Core 实际提供的公文等专项转换 |
| 合并与拆分 | 按序合并 PDF、合并表格、多图合成 TIFF，以及 PDF 逐页或按指定页拆分 |

对单输入操作，多选文件会排成批次。一项失败时保留已完成的结果，可以从当前面板仅重试失败项。合并操作只派发一个任务，输入顺序以列表为准。混合 PDF、OFD 和 XPS 时，优先采用 Core 公布的直接合并路线；若需分步，必须为每种非 PDF 输入找到可用的转 PDF 能力，并具备最终合并能力。可用路线以本机的 `/docwen capabilities` 为准。任一前置步骤失败或取消都会停止，临时 PDF 不会进入用户结果。

## 无模型命令和模型工具

`/docwen` 是直接执行的 Harness 命令，无需发起模型对话。例如：

```text
/docwen help
/docwen capabilities
/docwen capabilities validate.markdown
/docwen results
/docwen export MESSAGE_ID
/docwen process validate.docx
/docwen run {"action":"process","capabilityId":"merge.pdf.documents","sources":[{"kind":"workspace","path":"first.pdf"},{"kind":"workspace","path":"second.pdf"}],"options":{}}
```

用 `/docwen process` 时，在同一条命令中附上输入文件。模型使用独立的 `docwen` 工具，可查询操作、处理指定的文件，并按 ID 复用已保存的产物。在开放的模型轮次里，成功调用可通过 Harness 原生交付主文件。拆分 PDF 时，各个独立 PDF 会按顺序交付。所有入口的完整结果都能在会话面板中取得；如果 Markdown 带有图片链接，请下载整组 ZIP。

## 限额与结果保留

每个会话同时运行一个文档任务，整个宿主最多四个，每项限时五分钟。一次最多选择 64 个文件，单文件上限 32 MiB，输入合计 96 MiB。面板、`/docwen` 命令和 `docwen` 模型工具共用 64 项的文件或历史回复数量上限，并保留选择顺序。源文件和历史回复预览上限 2 MiB。排序、取消和失败项重试作用于当前批次。重启浏览器后，本机文件需重新选择。关闭活动会话或卸载插件会取消进行中的任务。成品分批列出，并一直保存在 `DSH_HOME`（默认 `~/.dsh`）下的 `docwen-dsh` 目录，直到用户移除。无法确认子进程退出时，会话继续保留占用，私有暂存也会保留，直至确认原进程已退出。

工作区文件通过 Harness 文件服务读取，并核对解析后的工作区归属。会话附件通过宿主提供的引用读取。插件在保存和交付时核对文件身份、大小和 SHA-256。多文件结果保留 Bundle 的逻辑路径，下载 ZIP 后可以继续使用相对图片链接。

## 从源码构建和验证

使用宿主支持的 Node 版本（`^24.22.3 || >=26.13.1`），在插件源码目录运行：

```sh
npm ci
npm run check
npm test
npm pack
```

生成的 `zhyx91-docwen-dsh-0.1.1.tgz` 归档包含宿主端、浏览器端及依赖许可说明。使用 `dsh plugin --profile web add ./zhyx91-docwen-dsh-0.1.1.tgz` 安装这个源码预览包，再运行 `dsh web`。也可用 `dsh plugin --profile web add git+https://github.com/ZHYX91/docwen-dsh.git#COMMIT_SHA` 安装已审查的固定提交；仅将 DSH 提示的该项构建许可加入这个 profile 的 `pnpm-workspace.yaml`。

执行 `npm ci` 后，把 `DSH_BIN` 设为已安装的 `@deepseek-ai/dsh/lib/bin.js`，把 `DOCWEN_DSH_EXECUTABLE` 设为 Core CLI 的绝对路径，运行 `node scripts/host-smoke.mjs`。脚本会打包插件，在临时 Web profile 中安装，验证两种图片来源、成稿与反向下载、会话分支与隔离、取消、无模型命令和原生工具交付。测试夹具向宿主提交历史轮次，验收无需在线模型账号。

浏览器验收需在测试环境安装 Playwright 及匹配的 Chromium，再执行 `node scripts/browser-smoke.mjs`。CI 工作流中列有宿主、Core、浏览器和运行环境的具体版本及准备步骤。
