import { MAX_FILES_PER_TASK } from './limits.js'

const messages = {
  docwen_not_found: 'DocWen was not found on the computer running Harness.',
  docwen_incompatible: 'This version of DocWen cannot connect to the plugin.',
  docwen_unavailable: 'DocWen was found but could not be started or contacted.',
  docwen_permission_denied: 'Harness does not have permission to run DocWen.',
  docwen_connection_timeout: 'DocWen did not respond to the connection check in time.',
  reply_unavailable: 'The selected reply is not available to export in this conversation.',
  reply_preview_too_large: 'The reply exceeds the 2 MiB preview limit.',
  preview_too_large: 'The file exceeds the 2 MiB preview limit.',
  task_busy: 'A document task is already occupying this conversation. Try again when it finishes.',
  result_already_saved: 'This task already has a saved result. Open it in the DocWen panel.',
  process_exit_unconfirmed: 'DocWen is still closing. Check saved results before trying again.',
  result_unconfirmed: 'Check the saved results before trying again.',
  input_too_large: 'The selected files exceed the size limit.',
  too_many_input_files: `A task accepts up to ${MAX_FILES_PER_TASK} input files, including linked images. Remove some files or split the document into smaller parts.`,
  result_too_large: 'The output exceeds the 96 MiB result limit. Try smaller documents or split the batch.',
  attachment_ambiguous: 'This attachment ID has several filenames. Specify the exact attachmentName.',
  file_not_found: 'The selected file or saved result could not be found.',
  file_access_denied: 'Harness could not access the selected file.',
  linked_image_unavailable: 'A linked image could not be read. Check that it is available in the conversation or its workspace.',
  markdown_image_missing: 'Add the images linked from the Markdown file, then try again.',
  markdown_image_ambiguous: 'Some image paths match the same filename. Add the Markdown file from the workspace with its image folders intact.',
  pdf_split_invalid_pages: 'Choose pages that exist in the PDF and leave at least one page unselected. A one-page PDF cannot be split.',
  pdf_split_shared_fields: 'This PDF has form fields shared across pages and cannot be split safely.',
  proofread_no_rules_enabled: 'Enable at least one proofreading check and try again.',
  invalid_request: 'Check the files and options selected for the task.',
  unsupported_operation: 'The installed DocWen cannot run this operation with these settings.',
  session_unavailable: 'The conversation is no longer available. Reopen it and try again.',
  request_cancelled: 'The document request was cancelled.',
  task_timeout: 'The document task took more than five minutes. Try a smaller file or batch.',
  operation_failed: 'DocWen could not complete the operation.',
} as const

export type IssueCode = keyof typeof messages

export class DocWenIssue extends Error {
  constructor(readonly code: IssueCode, message?: string) {
    super(message ?? messages[code])
  }
}

export function permissionDenied(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'EACCES' || code === 'EPERM'
}

export function documentIssue(error: unknown): DocWenIssue {
  if (error instanceof DocWenIssue) return error
  if (error instanceof SyntaxError) return new DocWenIssue('invalid_request')
  switch ((error as NodeJS.ErrnoException | undefined)?.code) {
    case 'ENOENT':
    case 'workspace-file/not-found': return new DocWenIssue('file_not_found')
    case 'EACCES':
    case 'EPERM': return new DocWenIssue('file_access_denied')
    default: return new DocWenIssue('operation_failed')
  }
}

export const issueStatus: Record<IssueCode, number> = {
  docwen_not_found: 404, docwen_incompatible: 409, docwen_unavailable: 503,
  docwen_permission_denied: 403, docwen_connection_timeout: 504,
  reply_unavailable: 404, reply_preview_too_large: 413, preview_too_large: 413,
  task_busy: 409, result_already_saved: 409, process_exit_unconfirmed: 409, result_unconfirmed: 409,
  input_too_large: 413, too_many_input_files: 413, result_too_large: 413, attachment_ambiguous: 422, file_not_found: 404, file_access_denied: 403,
  invalid_request: 400, unsupported_operation: 422, session_unavailable: 404, linked_image_unavailable: 422, markdown_image_missing: 422,
  markdown_image_ambiguous: 422,
  pdf_split_invalid_pages: 422, pdf_split_shared_fields: 422,
  proofread_no_rules_enabled: 422,
  request_cancelled: 499, task_timeout: 504, operation_failed: 422,
}
