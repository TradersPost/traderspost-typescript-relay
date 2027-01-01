/** Small helpers for what waits. None of their timers keeps the process up. */

/** Does something once for all who ask for it at the same time. */
export class Together<T> {
    readonly #do: () => Promise<T>
    #running: Promise<T> | undefined

    constructor(work: () => Promise<T>) {
        this.#do = work
    }

    run(): Promise<T> {
        this.#running ??= this.#do().finally(() => {
            this.#running = undefined
        })

        return this.#running
    }
}

/** A wait that can be cut short. When it is woken before it waits, the next wait ends at once. */
export class Pause {
    #woken = false
    #end: (() => void) | undefined

    async wait(milliseconds?: number): Promise<void> {
        if (!this.#woken) {
            const { promise, resolve } = Promise.withResolvers<void>()
            const timer = milliseconds === undefined ? undefined : setTimeout(resolve, milliseconds).unref()
            this.#end = resolve
            await promise
            clearTimeout(timer)
            this.#end = undefined
        }
        this.#woken = false
    }

    wake(): void {
        this.#woken = true
        this.#end?.()
    }
}

/** What comes of something, or an error when it takes too long. It is not stopped then. */
export async function within<T>(milliseconds: number, work: Promise<T>): Promise<T> {
    const { promise, reject } = Promise.withResolvers<never>()
    const timer = setTimeout(() => reject(new TookTooLong()), milliseconds).unref()
    try {
        return await Promise.race([work, promise])
    } finally {
        clearTimeout(timer)
    }
}

export class TookTooLong extends Error {
    constructor() {
        super('It took too long.')
    }
}

export async function sleep(milliseconds: number): Promise<void> {
    await new Pause().wait(milliseconds)
}
