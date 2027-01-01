import { setTimeout as sleep } from 'node:timers/promises'

/** Waits until something is there, or true. */
export async function until<T>(look: () => T | undefined | false, what: string): Promise<T> {
    for (let i = 0; i < 500; i++) {
        const found = look()
        if (found !== undefined && found !== false) {
            return found
        }
        await sleep(10)
    }

    throw new Error(`It did not happen: ${what}`)
}

/** A promise that the test ends by hand. */
export const gate = (): PromiseWithResolvers<void> => Promise.withResolvers<void>()
