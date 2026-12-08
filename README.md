# DocWen for DeepSeek Harness

[简体中文](README.zh-CN.md)

Export completed conversation replies, bring selected document sections into a draft, and run a local DocWen installation from Harness Web. Return to the same conversation to download the finished files.

## Install

The DSH plugin installer calls `pnpm`. Keep it on the same PATH as the host. The DSH source tree for this release pins `pnpm@11.28.5`.

DocWen DSH `0.1.1` supports DeepSeek Harness Web `0.2.3-alpha.2` and `0.2.3-alpha.3` with a local DocWen Machine v2 CLI. The Harness host and DocWen process must share a local filesystem. Install the CLI on the host's PATH or set `DOCWEN_DSH_EXECUTABLE` to its absolute executable path before starting Harness. A source-installed CLI commonly uses the executable name `docwen`.

For the `0.1.1` public preview, get `zhyx91-docwen-dsh-0.1.1.tgz` and `SHA256SUMS` from the matching entry on the [GitHub releases page](https://github.com/ZHYX91/docwen-dsh/releases) and verify the checksum. Before that entry appears, [build the archive from source](#build-and-verify-from-source) or install a reviewed commit. The earlier `0.1.0` archive supports Harness Web `0.2.3-alpha.2` only. Use DocWen `0.24.1` or later for the revised PDF layout and redistribution notices.

From the directory where you downloaded the archive, run:

```sh
dsh plugin --profile web add ./zhyx91-docwen-dsh-0.1.1.tgz
dsh web
```

The default executable is `DocWenCLI.exe` on Windows and `DocWenCLI` on other systems. In Harness, run `/docwen capabilities` to see which operations this computer can perform.

## Export your first reply to Word

1. Open a completed assistant reply and choose **Export Word…**. Expand **Source Markdown and referenced images** to check what will be exported. Reasoning, tool calls and unfinished replies are excluded.
2. Choose a template and any proofreading rules, then select **Export Word**. Referenced session images and workspace raster files are embedded. If an image is missing, restore it before exporting again.
3. When **Completed** appears, select the filename beside it to download the Word document. After closing the dialog, you can find it again under **Saved results** in this conversation’s **DocWen** panel, without starting another model turn.

## Combine replies or import a document

- To combine several replies in one Word document, open each reply’s export dialog and select **Include in combined export in the DocWen panel**. Order and export them in the **DocWen** panel.
- To import Word as Markdown, select a DOCX from your computer, workspace, attachments or a previous result in the panel. Choose **Download all files (ZIP)** and extract the archive so the Markdown can find its images. You can also preview a section and choose **Add section to draft**. This adds the section’s Markdown text only. Find any exported image files in the ZIP. Importing a file doesn’t automatically send its text to the model; you decide when to send the draft.
- Under **Saved results**, you can download an individual file or the whole group, or remove a result.

The workbench initially selects separate image files and standard Markdown image links for Word imports when Core offers those options. You can change either setting before importing.

Unfinished page numbers, numeric values and other array options stay in the current conversation when the panel changes width or is reopened. Correct any highlighted input before running the operation; resizing does not clear the draft or its validation message. Clear an optional numeric field completely to use the DocWen default; spaces and unfinished values such as `2e` remain invalid. Up and Down arrows adjust an unmodified numeric field within its declared bounds.

## File workbench

Choose files first. The panel offers compatible operations reported by the installed Core. Options, templates, numbering schemes and optimizations come from the same installation.

If **Refresh** removes a selected template, numbering scheme or option, the field keeps that selection and marks it **Unavailable selection**. Restore the resource and refresh, or choose an available value or **DocWen default** before exporting or running. An unavailable selection is never silently changed to a default.

Depending on the installed Core's capabilities, the workbench supports:

| Workflow | Examples |
|---|---|
| Convert and extract | Word or spreadsheets to Markdown, Markdown to Word or spreadsheets, Markdown tables or workbook sheets to CSV, HTML/ENEX import, fixed-layout document and TIFF extraction |
| Review or transform | Markdown proofreading report, heading numbering, or a copy of an existing DOCX with Word comments when the server advertises `validate.docx` |
| Render, OCR and optimize | PDF page images, OCR on supported inputs, and document-to-Markdown optimization routes advertised by Core |
| Merge and split | Ordered PDF merge, spreadsheet merge, images to TIFF, PDF page splits and specified page partitions |

For a single-input operation, selecting several files creates a batch. Successes remain available if another row fails. Retry failed rows from the same panel. Multi-input operations receive files in the displayed order as one task. Mixed PDF/OFD/XPS merging uses a compatible native merge if available; otherwise it requires an advertised PDF conversion for every non-PDF input and a PDF merge. Check `/docwen capabilities` for the routes offered by your installation. Private intermediate PDFs are never delivered. A failed or cancelled prerequisite stops the task.

## Commands and model tools

`/docwen` runs directly as a Harness command, including outside a model turn. Examples:

```text
/docwen help
/docwen capabilities
/docwen capabilities validate.markdown
/docwen results
/docwen export MESSAGE_ID
/docwen process validate.docx
/docwen run {"action":"process","capabilityId":"merge.pdf.documents","sources":[{"kind":"workspace","path":"first.pdf"},{"kind":"workspace","path":"second.pdf"}],"options":{}}
```

Attach the input files to `/docwen process`. The separate `docwen` model tool can discover capabilities, run a selected operation, and refer to saved results by ID. A successful tool call in an open turn can present the primary file through Harness. For a PDF split, it presents each independent PDF in order. The session panel retains the complete result group for all entry points; use its ZIP to keep Markdown and linked images together.

## Limits and lifecycle

One active document task per session, up to four across the host. Each task has a five-minute deadline. Inputs are limited to 64 files, 32 MiB per file and 96 MiB in total. The panel, `/docwen` commands and `docwen` model tool share the 64-item count limit for ordered files and completed replies. Source and historical reply previews are capped at 2 MiB. Reordering, cancellation and per-item retries apply to the current batch. After a browser restart, select local uploads again. Closing a live session or unloading the plugin cancels its active work. Saved results are listed in pages and remain under `docwen-dsh` in `DSH_HOME` (default `~/.dsh`) until removed. If subprocess exit is uncertain, the session stays busy and staging stays private until the original process is confirmed stopped.

Session workspace files use the Harness file service. The plugin verifies their resolved workspace identity before use. Session attachments are resolved from trusted Harness references. File identities, sizes and SHA-256 hashes are checked when saving results and again before delivery. The published file list and the ZIP preserve the Bundle's logical paths.

## Build and verify from source

In the plugin source checkout, use a supported Node version (`^24.22.3 || >=26.13.1`) and run:

```sh
npm ci
npm run check
npm test
npm pack
```

The resulting `zhyx91-docwen-dsh-0.1.1.tgz` archive includes the host, browser client and bundled dependency notices. Install this source preview with `dsh plugin --profile web add ./zhyx91-docwen-dsh-0.1.1.tgz`, then run `dsh web`. To install a reviewed commit directly, use `dsh plugin --profile web add git+https://github.com/ZHYX91/docwen-dsh.git#COMMIT_SHA` and allow only the install-time build key printed by DSH in that profile’s `pnpm-workspace.yaml`.

After `npm ci`, set `DSH_BIN` to the installed `@deepseek-ai/dsh/lib/bin.js` and `DOCWEN_DSH_EXECUTABLE` to the absolute path of the Core CLI. Run `node scripts/host-smoke.mjs`. It packs the plugin, installs it into a temporary Web profile, and checks a completed reply, two distinct image sources, Word and Markdown downloads, a fork, session isolation, cancellation, the slash command and native tool delivery. The fixture supplies the historical turn. An online model account is unnecessary.

For the browser test, install Playwright and its matching Chromium in the test environment and run `node scripts/browser-smoke.mjs`. The CI workflow records the exact host, Core, browser and runner setup.
