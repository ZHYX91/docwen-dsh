import { HttpFailure, type Text } from './client-model.js'
import type { IssueCode } from './issues.js'
import { MAX_FILES_PER_TASK } from './limits.js'

type UiIssueCode = IssueCode | 'preview_failed' | 'sections_unavailable' | 'reply_lookup_failed' | 'reply_preview_failed' | 'proofread_skipped' | 'saved_with_warnings' | 'cleanup_pending'
const messages: Record<UiIssueCode, [string, string]> = {
  docwen_not_found: ['DocWen was not found on the computer running Harness. Check that it is installed and can run, then select Check again.',
    '运行 Harness 的电脑上没有找到 DocWen · 博文简记。请确认已安装、当前账号可以运行它，再点「重新检查」。'],
  docwen_incompatible: ['This version of DocWen cannot connect. Install a supported version, then check again.',
    '当前版本的 DocWen · 博文简记 无法连接。请安装受支持的版本后重新检查。'],
  docwen_unavailable: ['DocWen could not start. Make sure it can run on the computer running Harness, then check again.',
    'DocWen · 博文简记 未能启动。请确认它能在运行 Harness 的电脑上打开，再重新检查。'],
  docwen_permission_denied: ['Harness cannot run DocWen. Check the program’s run permissions, then select Check again.',
    'Harness 没有权限运行 DocWen · 博文简记。请检查程序的运行权限，再点「重新检查」。'],
  docwen_connection_timeout: ['DocWen took too long to respond. Make sure it can open on the computer running Harness, then select Check again.',
    '等待 DocWen · 博文简记 响应超时。请确认它能在运行 Harness 的电脑上打开，再点「重新检查」。'],
  reply_unavailable: ['This reply is unavailable for export. Choose a completed reply in this conversation.',
    '这条回复无法导出。请选择当前会话中一条已完成的回复。'],
  reply_preview_too_large: ['This reply is too large to preview. You can still export it to Word or include it in a combined export.',
    '这条回复太长，无法预览。你仍可以导出为 Word，或将它加入合编列表。'],
  reply_lookup_failed: ['Could not check this reply. Close and reopen the export window to try again.',
    '暂时无法读取这条回复。请关闭导出窗口后重新打开。'],
  reply_preview_failed: ['Could not load the preview. You can still export this reply to Word.',
    '暂时无法预览。你仍可以把这条回复导出为 Word。'],
  task_busy: ['DocWen is busy. Try again after the current task finishes.', '博文简记正在处理任务，请稍后再试。'],
  result_already_saved: ['This result was already saved. Open it in Saved results.', '结果已保存，请到「已保存的结果」中打开。'],
  process_exit_unconfirmed: ['DocWen is still stopping. Wait before starting another task.', '博文简记仍在停止，请稍等再开始新任务。'],
  result_unconfirmed: ['DocWen could not confirm whether the file was saved.', '暂时无法确认文件是否已保存。'],
  input_too_large: ['The files exceed the size limit. Choose smaller files or split the batch.', '文件超出大小限制。请选择较小的文件，或分批处理。'],
  too_many_input_files: [`A task accepts up to ${MAX_FILES_PER_TASK} input files, including linked images. Remove some files or split the document into smaller parts.`,
    `每项任务最多接收 ${MAX_FILES_PER_TASK} 个输入文件，包括引用的图片。请减少文件数量，或拆分文档后分批处理。`],
  result_too_large: ['The output exceeds the 96 MiB result limit. Try smaller documents or split the batch.',
    '输出超出 96 MiB 的结果上限。请选择较小的文档，或分批处理。'],
  attachment_ambiguous: ['This attachment has several filenames. Choose the exact file from the list.', '这份附件有多个文件名，请从列表中选择所需的文件名。'],
  file_not_found: ['The file or result is no longer available. Choose it again.', '找不到这份文件或结果，请重新选择。'],
  file_access_denied: ['Harness cannot access this file. Choose an accessible file and try again.', 'Harness 无法访问这份文件。请选择有权访问的文件后重试。'],
  linked_image_unavailable: ['A linked image could not be read. Check that it is available in this conversation or its workspace, then try again.',
    '有一张引用的图片无法读取。请确认图片在当前会话或工作区中可以打开，再重试。'],
  markdown_image_missing: ['Add the images linked from the Markdown file, then try again.', '请一并添加 Markdown 引用的图片，再重试。'],
  markdown_image_ambiguous: ['Some image paths match the same filename. Add the Markdown file from the workspace with its image folders intact.',
    '有几处图片引用对应同一个文件名。请保留图片原有的文件夹结构，再从工作区添加 Markdown 文件。'],
  pdf_split_invalid_pages: ['Choose pages that exist in the PDF and leave at least one page unselected. A one-page PDF cannot be split.',
    '请选择文件中实际存在的页码，并至少留出一页。只有一页的 PDF 无法拆分。'],
  pdf_split_shared_fields: ['This PDF has form fields shared across pages and cannot be split safely.',
    '这份 PDF 的多页共用表单字段，博文简记无法安全拆分。'],
  proofread_no_rules_enabled: ['Enable at least one proofreading check and try again.', '请至少启用一项校对检查，再重试。'],
  invalid_request: ['Check the selected files and options, then try again.', '请检查所选文件和选项后重试。'],
  unsupported_operation: ['DocWen cannot use this operation for the selected files. Choose a different operation or files.',
    '当前操作不适用于所选文件。请更换操作或文件。'],
  session_unavailable: ['This conversation is unavailable. Open it again or switch to another conversation.',
    '当前会话无法使用。请重新打开会话，或切换到其他会话。'],
  request_cancelled: ['The request was cancelled.', '请求已取消。'],
  task_timeout: ['The task took more than five minutes. Try a smaller file or batch.', '这项任务超过了五分钟。请换一份较小的文件，或减少每批处理的文件。'],
  operation_failed: ['DocWen could not finish. Check the files and options before trying again.', '博文简记未能完成处理。请检查文件和选项后重试。'],
  preview_too_large: ['The preview is too large. Download the file to open it.', '预览内容过大。请下载文件后打开。'],
  preview_failed: ['The file could not be previewed. Open the original file or download the saved result.',
    '无法预览这份文件。请打开原文件或下载已保存的结果。'],
  sections_unavailable: ['No sections are available. Try opening another document.', '没有可选章节。请尝试打开另一份文档。'],
  proofread_skipped: ['The file was saved without proofreading. Enable at least one check to run proofreading.',
    '文件已保存，但未执行校对。需要校对时，请至少启用一项检查。'],
  cleanup_pending: ['Some temporary files remain. Ask the Harness administrator to check the cleanup record.',
    '部分临时文件未能清理。请联系 Harness 管理员查看清理记录。'],
  saved_with_warnings: ['The file was saved with a warning. Open the result to check it.', '文件已保存。请打开结果，检查内容是否符合预期。'],
}

function knownIssue(code: string | undefined): code is UiIssueCode {
  return !!code && Object.hasOwn(messages, code)
}

export function issueMessage(code: string | undefined, t: Text, fallback: UiIssueCode = 'operation_failed') {
  return t(...messages[knownIssue(code) ? code : fallback])
}

export function requestIssue(error: unknown, fallback: UiIssueCode = 'operation_failed'): UiIssueCode {
  if (!(error instanceof HttpFailure)) return fallback
  if (knownIssue(error.code)) return error.code
  if (error.status === 403) return 'file_access_denied'
  if (error.status === 404) return 'file_not_found'
  if (error.status === 413) return 'input_too_large'
  return fallback
}
