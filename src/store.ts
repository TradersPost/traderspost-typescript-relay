/**
 * Keeps what this server must still know after it slept or started again, and shares it with the other processes of the app.
 * Make one for the database that you have. The values are encrypted before they come here, so it only has to keep bytes.
 */
export interface Store {
    /** The value of a key, or null when there is none or its time is over. */
    get(key: string): Promise<Uint8Array | null>

    /** Keeps a value until `ends`, in place of the one before. */
    put(key: string, value: Uint8Array, ends: Date): Promise<void>

    /** Takes a value away, and says whether there was one. Of two calls at the same time only one may hear that there was. */
    delete(key: string): Promise<boolean>

    /** The keys that begin with `prefix`. Only a server that is always on asks. */
    keys(prefix: string): Promise<string[]>

    /**
     * Gives a key to `holder` for so many seconds, and says whether it did. It does not when another holder has the key and
     * their time is not over. The one who has it may claim it again, for longer, and gives it back with 0 seconds. It must do
     * this in one step, as an SQL "INSERT ... ON CONFLICT ... DO UPDATE ... WHERE" does. Claims and values are apart: a key
     * can have both.
     */
    claim(key: string, holder: string, seconds: number): Promise<boolean>
}

/** Keeps everything in this process, and forgets it when the process ends. It is what a server uses that is given no store. */
export class MemoryStore implements Store {
    readonly #values = new Map<string, { value: Uint8Array; ends: number }>()
    readonly #claims = new Map<string, { holder: string; ends: number }>()

    async get(key: string): Promise<Uint8Array | null> {
        const kept = this.#values.get(key)

        return kept !== undefined && kept.ends > Date.now() ? kept.value : null
    }

    async put(key: string, value: Uint8Array, ends: Date): Promise<void> {
        for (const [old, kept] of this.#values) {
            if (kept.ends <= Date.now()) {
                this.#values.delete(old)
            }
        }
        this.#values.set(key, { value, ends: ends.getTime() })
    }

    async delete(key: string): Promise<boolean> {
        const kept = this.#values.get(key)
        this.#values.delete(key)

        return kept !== undefined && kept.ends > Date.now()
    }

    async keys(prefix: string): Promise<string[]> {
        return [...this.#values]
            .filter(([key, kept]) => key.startsWith(prefix) && kept.ends > Date.now())
            .map(([key]) => key)
    }

    async claim(key: string, holder: string, seconds: number): Promise<boolean> {
        const held = this.#claims.get(key)
        if (held !== undefined && held.holder !== holder && held.ends > Date.now()) {
            return false
        }
        if (seconds > 0) {
            this.#claims.set(key, { holder, ends: Date.now() + seconds * 1000 })
        } else {
            this.#claims.delete(key)
        }

        return true
    }
}
