# DocWen for DeepSeek Harness 0.2.0 · Preview

## 中文

本预览版面向 DeepSeek Harness Web 0.2.3-alpha.3，调用本机的 DocWen · 博文简记。面板仍叫 **DocWen**，命令仍为 `/docwen`。

- 导出单条或多条已完成的回复，或从 Word 中选一节放入草稿。草稿不会自动发送。
- 文件处理按可用操作和所选文件匹配。批次中失败的项目可单独重试。若结果未确认，请先用面板的核对功能查找已有文件。
- 在 **已保存的结果** 中按时间翻页，打开结果查看完整 ID。同名文件可按时间和 ID 区分。包含图片等附属文件的 Markdown 可以整组下载 ZIP。
- 从 0.1.0 或 0.1.1 升级前，先停止 Harness 并备份其主目录下完整的 `docwen-dsh` 文件夹。升级后在原会话核对旧文件和下载内容。恢复备份前另存当前文件夹，避免覆盖升级后生成的结果。

请使用[安装与恢复说明](README.zh-CN.md)中指定的宿主版本。其他 Harness 版本尚未验证。请勿删除未能打开的旧结果，先检查备份中的清单和文件。

## English

This preview targets DeepSeek Harness Web 0.2.3-alpha.3 and uses the local DocWen installation. The panel name remains **DocWen** and the command remains `/docwen`.

- Export one or more completed replies to Word or add a section from a document to your draft. The plugin does not send the draft.
- Choose an operation that matches your files and installation. Retry failed batch items separately. If completion is uncertain, check for an existing result in the panel before retrying.
- Browse **Saved results** by time. Open a result to see its full ID and distinguish files with the same name. Download a ZIP to keep Markdown and its companion files together.
- Before upgrading from 0.1.0 or 0.1.1, stop Harness and back up the entire `docwen-dsh` directory under the Harness home. Check files and downloads in the original conversation after upgrading. Save newer results separately before restoring an older backup.

See the [installation and recovery instructions](README.md). Other Harness versions are unverified. If a saved result cannot be opened, check the manifest and files in your backup before deleting anything.
