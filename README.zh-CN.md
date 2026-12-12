# DeepSeek Harness 的 DocWen 插件

[English](README.md)

这个插件调用本机的 **DocWen · 博文简记** 处理文档。你可以在 Harness Web 中把已完成的回复导出为 Word，从文档中选一段加入草稿，或转换、校对、合并文件。处理完成后，可以回到会话里的 **DocWen** 面板下载文件。

## 安装并检查连接

1. 在运行 Harness 的电脑上安装 [博文简记 0.24.2](https://github.com/ZHYX91/docwen/releases/tag/0.24.2)，并准备 DeepSeek Harness Web 0.2.3-alpha.3。装插件时，运行 Harness 的终端需要能找到 `pnpm`。已验收的版本是 `11.28.5`。
2. 从 [GitHub 发布页](https://github.com/ZHYX91/docwen-dsh/releases) 下载对应版本的 `zhyx91-docwen-dsh-0.2.0.tgz` 和 `SHA256SUMS`，核对下载文件的校验值。如果发布页还没有这一版，可以[从源码构建安装包](#从源码构建和验证)。
3. 在下载目录打开终端，安装插件并启动 Harness Web。

   ```sh
   dsh plugin --profile web add ./zhyx91-docwen-dsh-0.2.0.tgz
   dsh web
   ```

4. 打开会话和右侧的 **DocWen** 面板。看到 **已连接到 DocWen · 博文简记。** 就可以开始使用。如果检查失败，按面板上的提示操作，再点 **重新检查**。

### 连接检查失败时

- **找不到博文简记。** 确认运行 Harness 的电脑已安装博文简记，并让 Harness 能在 PATH 中找到 Windows 上的 `DocWenCLI.exe` 或 Linux 上的 `DocWenCLI`。如果程序在其他位置，或者从源码装出的命令叫 `docwen`，请在启动 Harness 前将 `DOCWEN_DSH_EXECUTABLE` 设为程序的完整路径。确认运行 Harness 的账号有权打开该程序。改好后重新启动 Harness。
- **当前版本的博文简记无法连接。** 安装上面列出的版本，再点 **重新检查**。
- **Harness 没有权限运行博文简记。** 确认运行 Harness 的账号有权打开程序，再点 **重新检查**。
- **博文简记未能启动或响应。** 在运行 Harness 的电脑上尝试打开博文简记，再点 **重新检查**。

请把博文简记安装在运行 Harness 的环境里，并确保它能访问要处理的文件。

## 导出第一份 Word

1. 在一条已完成回复下方点 **导出 Word…**。如果想先看看原文，可以展开 **预览回复**。
2. 点 **导出 Word**。需要换模板或调整校对规则时，先展开 **更多选项**。
3. 看到 **已完成** 后，点文件名下载。关闭窗口后，也可以回到当前会话的 **DocWen** 面板，在 **已保存的结果** 中找到文件。

要合编多条回复，在每条回复的导出窗口勾选 **加入 DocWen 会话面板的合编列表**。到面板中排好顺序，再点 **合编并导出 Word**。标题等文档属性取自排在第一位的回复。如果几条回复有同名标题，合编后指向这些标题的链接可能只显示为文字。需要保留这些跳转时，可逐条导出。

## 从文档选段或处理文件

- **从文档选段。** 在 DocWen 面板点 **从文档选段**。如果是新文档，添加 Word 文件，选择 **Word → Markdown**，再点 **开始处理**。如果文档已转成 Markdown，可以直接在 **已保存的结果** 中打开。点 **打开结果**，选好 **章节**，再点 **将所选章节加入草稿**。是否发送，由你在草稿中决定。草稿会保留章节文字和它引用的脚注。如需一起发送图片，点 **下载完整结果（ZIP）**，再把解压出的图片添加到消息里。
- **转换或处理文件。** 点 **转换或处理文件**。可以添加本机文件、当前项目的文件、会话附件或之前保存的结果。给会话添加新附件后，点 **刷新附件** 更新列表。先选文件，再选适用的操作。想修改默认设置时，展开 **更多选项**。
- **下载结果。** 如果 Markdown 结果包含附属文件，可以在 **已保存的结果** 中直接点 **下载完整结果（ZIP）**，解压即可保留原有文件结构。其他结果仍可直接下载单个文件，也可以打开结果后下载完整 ZIP。

一次选多个文件做单文件操作时，插件会逐个处理。某个文件失败后，已完成的文件仍可下载。点 **重试失败项** 可以只重试失败的文件。如果连接故障使批次暂停，先点 **重新检查**，再点 **继续处理未完成项**。如果结果未确认，请先在面板点 **核对并重试未完成项**，或在导出窗口点 **核对并重试此任务**，再开始新任务。插件会先查找原任务的结果，需要重试时也会沿用原任务。合并文件前，按最终需要的顺序排好输入文件。

具体可用操作取决于你安装的博文简记版本，常见操作包括 Word 和表格转换、校对、识别文字，以及合并或拆分 PDF。面板会显示适合这些文件的操作。

面板关闭或调整宽度后，没填完的选项会留在当前会话。请先改正提示有误的输入，再执行操作。可选数值清空后会使用默认值。点 **刷新** 后，如果原模板或选定值已不可用，请重新选择，或选择 **使用博文简记默认设置**。如果博文简记已不再提供某个选项，请点 **清除不可用选项**，再用其余设置继续。

## 文件限制与保存位置

每项任务最多接收 64 个输入文件，包括插件根据 Markdown 引用自动加入的图片。单个输入文件最多 32 MiB，合计最多 96 MiB。单个输出文件和整组输出结果均以 96 MiB 为上限。再次处理已保存的结果时，单个输入文件仍以 32 MiB 为上限。预览最多 2 MiB。较长的回复仍可导出。合并后的回复正文和引用图片共用上述输入限制。已保存文件太大，无法预览时，可以下载完整文件。每个会话可以同时处理一个任务，整台 Harness 电脑最多同时处理四个。每项任务最多运行五分钟。

已保存的结果按创建时间从新到旧排列。同一时间的结果按结果 ID 降序排列。没有时间记录的结果排在最后，也按 ID 降序排列。文件名相同时，可用结果 ID 末八位区分。恢复文件时的修改时间不影响顺序。

插件可直接读取 0.1.0 和 0.1.1 保存的结果，不会改写原清单。结果位于 Harness 主目录（`DSH_HOME`，默认 `~/.dsh`）下的 `docwen-dsh`。备份或恢复前请停止 Harness，保留整个目录及其访问权限。恢复前先另存现有目录，避免覆盖升级后新增的结果。将备份完整放回原位置，用原会话重新打开面板，插件会从清单重建索引。请核对文件名、结果 ID 和下载内容。若无法打开，请保留原件并检查备份中的 `result.json` 与 `files` 是否齐全。

重启浏览器后，需要重新选择尚未上传的本机文件。关闭活动会话或卸载插件会取消正在处理的任务。如果博文简记还在停止，请等它停下后再开始新任务。处理完成的文件可以回到面板下载，直到你删除结果。

## 命令与模型工具

Harness 命令 `/docwen` 可以直接运行。可以试用 `/docwen help`、`/docwen capabilities`、`/docwen results` 或 `/docwen export MESSAGE_ID`。用命令校对 Word 时，可在 `/docwen process validate.docx` 命令中附上文件。模型工具 `docwen` 可以查询可用操作、处理文件和引用已有结果。对话中交付的成品也能在 **已保存的结果** 中找到。

要用命令停止任务，先在同一会话中运行 `/docwen status`，查看当前任务的 ID，再运行 `/docwen cancel TASK_ID`。

按指定顺序合并两个 PDF 的命令示例：

```text
/docwen run {"action":"process","capabilityId":"merge.pdf.documents","sources":[{"kind":"workspace","path":"first.pdf"},{"kind":"workspace","path":"second.pdf"}],"options":{}}
```

## 从源码构建和验证

在源码目录使用 Node `^24.22.3 || >=26.13.1`。

构建时，npm 按锁文件校验 `vendor/` 中的 Machine 客户端归档。宿主插件已内嵌客户端，构建时无需另行检出博文简记源码。

`contracts/` 下的测试数据单独按 [AGPL-3.0-or-later](contracts/LICENSE) 许可分发，不进入插件包。

```sh
npm ci
npm run check
npm test
npm pack
```

按安装步骤安装生成的 `zhyx91-docwen-dsh-0.2.0.tgz`。也可以用 `dsh plugin --profile web add git+https://github.com/ZHYX91/docwen-dsh.git#COMMIT_SHA` 安装已经审查的固定提交，并在对应 profile 的 `pnpm-workspace.yaml` 中允许 Harness 提示的那一项构建许可。

实装测试需将 `DSH_BIN` 设为测试环境中 `@deepseek-ai/dsh/lib/bin.js` 的路径，将 `DOCWEN_DSH_EXECUTABLE` 设为 DocWen CLI 的完整路径，再运行 `node scripts/host-smoke.mjs`。浏览器测试需要 Playwright 和匹配的 Chromium，再运行 `node scripts/browser-smoke.mjs`。[CI 工作流](.github/workflows/ci.yml)记录宿主、浏览器的版本和 DocWen 发行包校验方式。两项测试都使用临时配置和准备好的会话样本。

## 反馈与支持

使用 [GitHub Issues](https://github.com/ZHYX91/docwen-dsh/issues/new/choose) 提问、报告问题或提出建议。敏感事项和疑似漏洞仅通过 [GitHub 私密漏洞报告](https://github.com/ZHYX91/docwen-dsh/security/advisories/new) 提交。仅仓库所有者和受邀协作者可提交 PR。
