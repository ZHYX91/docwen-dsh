export interface InputSlot {
  role: string
  min_items: number
  max_items?: number
  media_types: string[]
}
interface InputSelection { media: string; role?: string }

export function matchInputSlots<T extends InputSlot>(slots: T[], files: InputSelection[]): T[] | undefined {
  if (slots.some(slot => !Array.isArray(slot.media_types))) return
  const selected: T[] = []
  for (const file of files) {
    const possible = slots.filter(slot => slot.media_types.includes(file.media))
    const slot = file.role
      ? possible.find(value => value.role === file.role)
      : possible.find(value => value.role === 'source') ?? (possible.length === 1 ? possible[0] : undefined)
    if (!slot) return
    selected.push(slot)
  }
  return selected
}

export function fitsInputSlots<T extends InputSlot>(slots: T[], selected: T[]): boolean {
  const counts = new Map<T, number>()
  for (const slot of selected) counts.set(slot, (counts.get(slot) ?? 0) + 1)
  return slots.every(slot => {
    const count = counts.get(slot) ?? 0
    return Number.isSafeInteger(slot.min_items) && count >= slot.min_items &&
      (slot.max_items === undefined || (Number.isSafeInteger(slot.max_items) && count <= slot.max_items))
  })
}
