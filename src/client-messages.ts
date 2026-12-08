import { HttpFailure, type Text } from './client-model.js'
import type { IssueCode } from './issues.js'

type UiIssueCode = IssueCode | 'preview_too_large' | 'preview_failed' | 'sections_unavailable' | 'proofread_skipped' | 'saved_with_warnings'
const messages: Record<UiIssueCode, [string, string]> = {
  docwen_not_found: ['DocWen was not found on the computer running Harness. Follow the setup guide, then check again.',
    '运行 Harness 的电脑上没有找到 DocWen。请按安装说明设置后重新检查。'],
  docwen_incompatible: ['This version of DocWen cannot connect. Install a supported version, then check again.',
    '当前 DocWen 版本无法连接。请安装受支持的版本后重新检查。'],
  docwen_unavailable: ['DocWen could not start. Make sure it can run on the computer running Harness, then check again.',
    'DocWen 未能启动。请确认它能在运行 Harness 的电脑上打开，再重新检查。'],
  task_busy: ['DocWen is busy. Try again after the current task finishes.', 'DocWen 正在处理任务，请稍后再试。'],
  process_exit_unconfirmed: ['DocWen is still stopping. Wait before starting another task.', 'DocWen 仍在停止，请稍等再开始新任务。'],
  result_unconfirmed: ['DocWen could not confirm the result. Check Saved results before retrying.',
    '暂时无法确认文件是否已保存。重试前请先查看「已保存的结果」。'],
  input_too_large: ['The files exceed the size limit. Choose smaller files or split the batch.', '文件超出大小限制。请选择较小的文件，或分批处理。'],
  file_not_found: ['The file or result is no longer available. Choose it again.', '找不到这份文件或结果，请重新选择。'],
  file_access_denied: ['Harness cannot access this file. Choose an accessible file and try again.', 'Harness 无法访问这份文件。请选择有权访问的文件后重试。'],
  linked_image_unavailable: ['A linked image could not be read. Check that it is available in this conversation or its workspace, then try again.',
    '有一张引用的图片无法读取。请确认图片在当前会话或工作区中可以打开，再重试。'],
  invalid_request: ['Check the selected files and options, then try again.', '请检查所选文件和选项后重试。'],
  unsupported_operation: ['DocWen cannot use this operation for the selected files. Choose a different operation or files.',
    '当前操作不适用于所选文件。请更换操作或文件。'],
  session_unavailable: ['This conversation is unavailable. Open it again or switch to another conversation.',
    '当前会话无法使用。请重新打开会话，或切换到其他会话。'],
  request_cancelled: ['The request was cancelled.', '请求已取消。'],
  operation_failed: ['DocWen could not finish. Check the files and options before trying again.', 'DocWen 未能完成处理。请检查文件和选项后重试。'],
  preview_too_large: ['This file is too large to preview. Download it to open it.', '文件过大，无法预览。请下载后打开。'],
  preview_failed: ['The file could not be previewed. Open the original file or download the saved result.',
    '无法预览这份文件。请打开原文件或下载已保存的结果。'],
  sections_unavailable: ['No sections are available. Try opening another document.', '没有可选章节。请尝试打开另一份文档。'],
  proofread_skipped: ['The file was saved. DocWen could not run the requested proofreading checks.',
    '文件已保存，DocWen 未能执行所选的校对检查。'],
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
