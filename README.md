# DocWen for DeepSeek Harness

[简体中文](README.zh-CN.md)

Use DocWen in Harness Web to export a completed reply to Word, add a document section to a draft, or convert, check and combine files. The **DocWen** panel in the conversation keeps the finished files available for download.

## Install and check the connection

1. On the computer running Harness, install [DocWen 0.24.2](https://github.com/ZHYX91/docwen/releases/tag/0.24.2) and prepare DeepSeek Harness Web 0.2.3-alpha.3. Harness needs `pnpm` on its PATH when installing the plugin. The tested version is `11.28.5`.
2. Get `zhyx91-docwen-dsh-0.2.0.tgz` and `SHA256SUMS` from the matching entry on the [release page](https://github.com/ZHYX91/docwen-dsh/releases) and verify the downloaded file. Before that entry is available, [build the package from source](#build-and-verify-from-source).
3. Open a terminal in the download folder, install the plugin and start Harness Web.

   ```sh
   dsh plugin --profile web add ./zhyx91-docwen-dsh-0.2.0.tgz
   dsh web
   ```

4. Open a conversation and its **DocWen** panel. **DocWen is connected.** means you can start. If the check fails, follow the instruction shown in the panel and select **Check again**.

### If the connection check fails

- **DocWen was not found.** On the computer running Harness, make `DocWenCLI.exe` on Windows or `DocWenCLI` on Linux available on PATH. If the executable is elsewhere or was installed from source as `docwen`, set `DOCWEN_DSH_EXECUTABLE` to its full path before starting Harness. Confirm the account running Harness can open the executable. Restart Harness after changing its environment.
- **This version of DocWen cannot connect.** Update DocWen to the version listed above and select **Check again**.
- **Harness cannot run DocWen.** Check that the account running Harness has permission to open the DocWen executable, then select **Check again**.
- **DocWen could not start or respond.** Try opening DocWen on the computer running Harness, then select **Check again**.

Install DocWen in the environment that runs Harness, with access to the files you want to process.

## Export your first reply to Word

1. Under a completed reply, select **Export Word…**. If you want to look at the source first, open **Preview reply**.
2. Select **Export Word**. To change the template or proofreading rules, open **More options** first.
3. When **Completed** appears, select the filename to download it. You can also return to **Saved results** in the conversation’s **DocWen** panel.

To combine replies, open **Export Word…** for each reply and select **Include in combined export in the DocWen panel**. Set the order there and select **Export combined Word document**. The first reply supplies document properties such as the title. When replies share a heading, links to that heading may appear as plain text in the combined Word file. Export the replies separately to keep their heading links.

## Choose a document section or process files

- **Choose a document section.** In the DocWen panel, select **Choose a document section**. For a new Word file, add it, choose **Word → Markdown**, and select **Run**. For a document you have already converted, go straight to its saved Markdown result. Select **Open result**, pick a **Section** and select **Add section to draft**. You decide when to send the draft. This adds the section text and its footnotes. To include its images, select **Download all files (ZIP)** and attach the images from the ZIP to your message.
- **Convert or process files.** Select **Convert or process files**. Add local files, files from the current project, conversation attachments or a previous result. Use **Refresh attachments** after adding an attachment to the conversation. Choose an operation offered for the files you selected. Open **More options** when you need to change the defaults.
- **Saved results.** For Markdown results with companion files, select **Download all files (ZIP)** directly in **Saved results**. Extract the ZIP to keep the original file layout. For other results, download an individual file or open the result to download the ZIP.

For one-file operations, selecting several files runs them in a batch. Completed files remain available if another file fails. Select **Retry failed items** to try those files again. If a connection failure pauses the batch, select **Check again**, then **Resume unfinished items**. If DocWen cannot confirm a result, select **Check and retry unfinished items** in the panel or **Check and retry this task** in the export window. DocWen looks for the original result and uses the same task if it needs to retry. For a merge, arrange the inputs in the order you want them in the result.

Refreshing **Saved results** confirms a matching task when its main file is listed. Deleting the result removes its retry entry. If you can no longer provide the input, select **Stop checking…** and confirm. This frees the queue without deleting anything. The original result may still appear later, so check **Saved results** before repeating the task.

The available operations depend on your DocWen installation. They can include Word and spreadsheet conversion, proofreading, text recognition, and merging or splitting PDFs. The panel shows the operations that fit the files you chose.

Unfinished options stay with the current conversation when the panel is closed or resized. Fix the field highlighted in the form before running again. An optional numeric field uses the default when it is empty. If your chosen template or value becomes unavailable after **Refresh**, pick an available value or **DocWen default**. If DocWen stops offering an entire option, select **Clear unavailable options** to keep working with the remaining settings.

## Limits and saved files

Each request accepts up to 64 input files, including any images the plugin adds from Markdown links. Inputs are limited to 32 MiB per file and 96 MiB in total. The output can be up to 96 MiB per file and per result group. The 32 MiB per-file input limit also applies when reusing a saved result. Previews are limited to 2 MiB. Section previews also count the full response, including shared notes repeated in each section and any separate draft text. Longer replies can still be exported. The combined reply text and its linked images share the input limits. For a saved file too large to preview, download the full file. You can run one document task per conversation and up to four on the same Harness host. Each task has five minutes to finish.

Saved results appear newest first by creation time. Ties are sorted by result ID in descending order. Results without a recorded time appear last, also by descending ID. The last eight characters of the result ID help distinguish identical filenames. Restoring a folder does not change this order.

The plugin opens results saved by 0.1.0 and 0.1.1 without rewriting their manifests. Results live in `docwen-dsh` under the Harness home directory (`DSH_HOME`, usually `~/.dsh`). Stop Harness before backing up or restoring the entire folder, including its permissions. Before restoring, save the current folder separately to preserve newer results. Put the backup back in its original location and reopen the panel in the original conversation. The plugin rebuilds the index from the manifests. Check the filenames, result IDs and downloads. If a result will not open, keep the original and check that the backup includes both `result.json` and `files`.

After restarting the browser, select local files again. Closing a live session or unloading the plugin cancels its active work. When DocWen is still stopping, wait for the previous task to finish stopping before starting another. Saved files remain available through the panel until you remove them.

If temporary files remain, a completed save or deletion still stands. Ask the Harness administrator to check `docwen-dsh/<session hash>/.cleanup-*.json` in the DSH data directory. Each record identifies the task or result, the relative directory name and the directory identity. Before reclaiming that directory and archiving the record, verify its identity, check for links and active use, and confirm that the original process has exited. A workspace with an unconfirmed exit contains `.awaiting-exit.json`. Leave it in place.

## Find or remove an older result

In **Saved results**, choose **Load older results** to see the next page. Use the time and the ID suffix to distinguish files with the same name. **Open result** shows the full ID. For a listing in the conversation, run `/docwen results`. If the response includes `next`, pass that value to `/docwen results CURSOR`. A null `created` means the saved result has no recorded time.

Choose **Delete…** and then **Delete result** to remove the entire result, including its companion files. Download a copy first if you need to keep it. Once Harness confirms deletion, the panel removes those files from your current selection. Other selected files and draft settings stay in place.

## Commands and model tools

The Harness command `/docwen` runs directly. Try `/docwen help`, `/docwen capabilities`, `/docwen results` or `/docwen export MESSAGE_ID`. To check a Word document from a command, attach the file to `/docwen process validate.docx`. The `docwen` model tool can list operations, run a selected task and refer to previous results. Files delivered during a model turn are also available under **Saved results**.

To stop a task from a command, use `/docwen status` in the same conversation to find its ID, then run `/docwen cancel TASK_ID`.

For an ordered merge with explicit input files:

```text
/docwen run {"action":"process","capabilityId":"merge.pdf.documents","sources":[{"kind":"workspace","path":"first.pdf"},{"kind":"workspace","path":"second.pdf"}],"options":{}}
```

## Build and verify from source

Use Node `^24.22.3 || >=26.13.1` in the checkout. The Machine client archive in `vendor/` is pinned in the npm lockfile and bundled into the host plugin. Building does not require a Core checkout.

DSH requests Machine 2.0. It offers operations only when the client understands the input slots, declared defaults and result relationships, and the required dependencies are available. The host checks the selected operation again before execution.

For a client update, verify the archive against the Core build receipt, replace the whole file and update `vendor/SHA256SUMS` and the npm lockfile. Refresh `contracts/` from the same Core revision and verify the export. This checkout uses a development build. Replace it with the verified release archive before publishing.

The test fixtures under `contracts/` are distributed separately under [AGPL-3.0-or-later](contracts/LICENSE). The plugin package excludes them.

```sh
npm ci
npm run check
npm test
npm pack
```

Install the resulting `zhyx91-docwen-dsh-0.2.0.tgz` as above. To install a reviewed source commit, run `dsh plugin --profile web add git+https://github.com/ZHYX91/docwen-dsh.git#COMMIT_SHA` and allow the specific install-time build key that Harness reports in the profile’s `pnpm-workspace.yaml`.

For installed-host tests, set `DSH_BIN` to `@deepseek-ai/dsh/lib/bin.js` in the test host installation and `DOCWEN_DSH_EXECUTABLE` to the absolute DocWen CLI path. Run `node scripts/host-smoke.mjs`. For browser coverage, supply Playwright with its matching Chromium and run `node scripts/browser-smoke.mjs`. [CI](.github/workflows/ci.yml) records the host and browser setup and uses the verified DocWen release archive. Both tests use a disposable profile and work with the provided conversation fixture.

## Support and feedback

Use [GitHub Issues](https://github.com/ZHYX91/docwen-dsh/issues/new/choose) for questions, bug reports and suggestions. For sensitive matters or suspected vulnerabilities, use only [GitHub private vulnerability reporting](https://github.com/ZHYX91/docwen-dsh/security/advisories/new). Only the repository owner and invited collaborators may submit pull requests.
