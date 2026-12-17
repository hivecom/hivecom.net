// Fitting an outgoing chat message to the server's byte limits. Every cap here
// is counted in UTF-8 bytes, which is how the server counts them.

const encoder = new TextEncoder()

export function utf8Len(text: string): number {
  return encoder.encode(text).length
}

/** One PRIVMSG of an outgoing message. */
export interface WirePiece {
  text: string

  /** Joins the piece before it with no newline: one logical line cut to fit. */
  concat: boolean
}

/** A blank line goes out as one space. The server drops an empty trailing PRIVMSG. */
export function wireLine(text: string): string {
  return text === '' ? ' ' : text
}

/**
 * Cut one line into chunks of at most `maxBytes`. A cut lands after the last
 * space that fits, and only falls inside a word when the chunk has no space.
 * The chunks concatenate back to the line exactly.
 */
export function splitToByteBudget(line: string, maxBytes: number): string[] {
  if (utf8Len(line) <= maxBytes)
    return [line]

  const chunks: string[] = []
  let start = 0
  let bytes = 0

  // Just past the last space in the open chunk, and the chunk's size up to there.
  let breakAt = -1
  let breakBytes = 0

  for (let i = 0; i < line.length;) {
    const point = line.codePointAt(i) ?? 0
    const size = point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4

    // Twice at most: once at the space, and again if what follows it still
    // doesn't leave room for this character.
    while (bytes + size > maxBytes && i > start) {
      const cut = breakAt > start ? breakAt : i

      chunks.push(line.slice(start, cut))
      bytes = cut === i ? 0 : bytes - breakBytes
      start = cut
      breakAt = -1
    }

    bytes += size
    i += point > 0xFFFF ? 2 : 1

    if (point === 0x20) {
      breakAt = i
      breakBytes = bytes
    }
  }

  chunks.push(line.slice(start))

  return chunks
}

/** Lines to pieces, each within `lineBudget` bytes. */
export function toWirePieces(lines: string[], lineBudget: number): WirePiece[] {
  return lines.flatMap(line =>
    splitToByteBudget(line, lineBudget).map((text, idx) => ({ text, concat: idx > 0 })),
  )
}

/**
 * Group pieces into draft/multiline batches within the server's caps. A cap of
 * 0 means the server didn't state one.
 */
export function planBatches(pieces: WirePiece[], maxLines: number, maxBytes: number): WirePiece[][] {
  const lineCap = maxLines > 0 ? maxLines : Number.POSITIVE_INFINITY
  const byteCap = maxBytes > 0 ? maxBytes : Number.POSITIVE_INFINITY
  const batches: WirePiece[][] = []
  let current: WirePiece[] = []
  let bytes = 0

  for (const piece of pieces) {
    const size = utf8Len(wireLine(piece.text))

    // The server bills a byte for the newline it puts between two lines.
    const newline = current.length > 0 && !piece.concat ? 1 : 0

    // Never close an empty batch: a piece over the cap still goes out alone.
    if (current.length > 0 && (current.length >= lineCap || bytes + newline + size > byteCap)) {
      batches.push(current)
      current = []
      bytes = 0
    }

    // A batch can't open on a continuation, since there's nothing before it to join.
    if (current.length === 0) {
      current.push({ ...piece, concat: false })
      bytes = size
    }
    else {
      current.push(piece)
      bytes += newline + size
    }
  }

  if (current.length > 0)
    batches.push(current)

  return batches
}

/** The message a batch reads as once its pieces are joined back up. */
export function batchText(batch: WirePiece[]): string {
  return batch.reduce((text, piece, idx) => {
    if (idx === 0)
      return piece.text

    return `${text}${piece.concat ? '' : '\n'}${piece.text}`
  }, '')
}
