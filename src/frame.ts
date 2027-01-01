/** A message of the stream, as it came, so that what this server does not know goes on too. */
export type Frame = Record<string, unknown>

export function isFrame(value: unknown): value is Frame {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The message in a text, or undefined when there is none. */
export function frameOf(text: string): Frame | undefined {
    try {
        const value: unknown = JSON.parse(text)

        return isFrame(value) ? value : undefined
    } catch {
        return undefined
    }
}

/** A text in a message, or an empty one when there is none. */
export function textIn(frame: Frame, name: string): string {
    const value = frame[name]

    return typeof value === 'string' ? value : ''
}
