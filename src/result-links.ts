import type { Result } from './documents.js'
import { MARKDOWN } from './media.js'

const companionRelations = new Set(['attachment_of', 'fragment_of', 'resource_of'])

export function hasMarkdownCompanionFiles(result: Result): boolean {
  if (!result.files.some(file => file.id === result.primary && file.media === MARKDOWN)) return false
  return result.relations?.some(relation =>
    companionRelations.has(relation.type) && relation.target_artifact_id === result.primary &&
    relation.source_artifact_id !== result.primary && result.files.some(file => file.id === relation.source_artifact_id),
  ) ?? false
}

export function markdownDownloadNotice(result: Result): string | undefined {
  if (hasMarkdownCompanionFiles(result)) {
    return 'This Markdown result includes other files. In Saved results in the DocWen panel, select Download all files (ZIP) next to the Markdown filename to keep the files together.'
  }
}
