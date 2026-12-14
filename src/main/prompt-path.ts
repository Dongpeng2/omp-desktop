const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })

export function promptPath(path: string): string {
  let shown = ""
  let start = 0
  let separator = 0
  let separatorWidth = 0
  let width = 0
  for (const { segment, index } of graphemes.segment(path)) {
    const cells = segment.length === 1 && segment.charCodeAt(0) < 128 ? 1 : 2
    if (width + cells > 40 && separator > start) {
      shown += `${path.slice(start, separator)}\n`
      start = separator
      width -= separatorWidth
    }
    if (width + cells > 40) {
      shown += `${path.slice(start, index)}\n`
      start = index
      width = 0
    }
    width += cells
    if (segment === "\\" || segment === "/") {
      separator = index + 1
      separatorWidth = width
    }
  }
  return shown + path.slice(start)
}
