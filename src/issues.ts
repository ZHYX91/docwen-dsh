const messages = {
  docwen_not_found: 'DocWen was not found on the computer running Harness.',
  docwen_incompatible: 'This version of DocWen cannot connect to the plugin.',
  docwen_unavailable: 'DocWen was found but could not be started or contacted.',
  task_busy: 'A document task is already occupying this conversation. Try again when it finishes.',
  process_exit_unconfirmed: 'DocWen is still closing. Check saved results before trying again.',
  result_unconfirmed: 'Check the saved results before trying again.',
  input_too_large: 'The selected files exceed the size limit.',
  file_not_found: 'The selected file or saved result could not be found.',
  file_access_denied: 'Harness could not access the selected file.',
  linked_image_unavailable: 'A linked image could not be read. Check that it is available in the conversation or its workspace.',
  invalid_request: 'Check the files and options selected for the task.',
  unsupported_operation: 'The installed DocWen cannot run this operation with these settings.',
  session_unavailable: 'The conversation is no longer available. Reopen it and try again.',
  request_cancelled: 'The document request was cancelled.',
  operation_failed: 'DocWen could not complete the operation.',
} as const

export type IssueCode = keyof typeof messages

export class DocWenIssue extends Error {
  constructor(readonly code: IssueCode, message?: string) {
    super(message ?? messages[code])
  }
}

export function documentIssue(error: unknown): DocWenIssue {
  if (error instanceof DocWenIssue) return error
  if (error instanceof SyntaxError) return new DocWenIssue('invalid_request')
  switch ((error as NodeJS.ErrnoException | undefined)?.code) {
    case 'ENOENT': return new DocWenIssue('file_not_found')
    case 'EACCES':
    case 'EPERM': return new DocWenIssue('file_access_denied')
    default: return new DocWenIssue('operation_failed')
  }
}

export const issueStatus: Record<IssueCode, number> = {
  docwen_not_found: 404, docwen_incompatible: 409, docwen_unavailable: 503,
  task_busy: 409, process_exit_unconfirmed: 409, result_unconfirmed: 409,
  input_too_large: 413, file_not_found: 404, file_access_denied: 403,
  invalid_request: 400, unsupported_operation: 422, session_unavailable: 404, linked_image_unavailable: 422,
  request_cancelled: 499, operation_failed: 422,
}
