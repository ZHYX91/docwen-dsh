import type { Result } from './documents.js'
import { MARKDOWN } from './media.js'

export function hasLinkedMarkdownImages(result: Result): boolean {
  if (!result.files.some(file => file.id === result.primary && file.media === MARKDOWN)) return false
  return result.relations?.some(relation =>
    relation.type === 'resource_of' && relation.role === 'image' && relation.target_artifact_id === result.primary &&
    result.files.some(file => file.id === relation.source_artifact_id && file.media.toLowerCase().startsWith('image/')),
  ) ?? false
}

export function markdownDownloadNotice(result: Result): string | undefined {
  if (hasLinkedMarkdownImages(result)) {
    return 'This Markdown has linked images. In Saved results in the DocWen panel, select Download all files (ZIP) next to the Markdown filename to keep the document and images together.'
  }
}
