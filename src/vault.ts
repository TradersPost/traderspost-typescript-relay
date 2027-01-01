import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto'
import type { Log } from './config.ts'
import { Refused } from './refused.ts'
import { MemoryStore, type Store } from './store.ts'
import { STORE, type Times } from './times.ts'
import { sleep, within } from './waiting.ts'

const SHORTEST_SECRET = 32
const CIPHER = 'aes-256-gcm'
const NONCE = 12
const TAG = 16
const ENDS = 8
const ASK_AGAIN = 200

export const makeSecret = (): string => randomBytes(32).toString('hex')

/** What stands for a secret in the store, so that a look in the store gives nobody the secret. */
export const hashed = (secret: string): string => createHash('sha256').update(secret).digest('hex')

/** The store did not answer. Not a 401, as the client would sign out. */
export class StoreFailed extends Refused {
    override readonly name = 'StoreFailed'

    constructor(cause: unknown) {
        super(503, 'not_ready', 'Nothing was sent. Try again in a moment.', { cause })
    }

    get why(): string {
        return String(this.cause)
    }
}

/**
 * Encrypts what goes into the store, with AES-256-GCM. The key of a value is sealed with it, so nobody who can write to the
 * store can put the sign-in of one person in the place of another.
 */
export class Vault {
    readonly #store: Store
    readonly #key: Buffer
    readonly #times: Times
    readonly #log: Log
    readonly #busy = new Set<Promise<unknown>>()

    constructor(store: Store | undefined, secret: string, times: Times, log: Log) {
        const used = store === undefined ? makeSecret() : secret
        if (used.length < SHORTEST_SECRET) {
            throw new Error(
                'A store needs a secret of 32 characters or more, such as what "openssl rand -hex 32" prints.',
            )
        }
        this.#store = store ?? new MemoryStore()
        this.#key = Buffer.from(hkdfSync('sha256', used, '', 'traderspost typescript relay store', 32))
        this.#times = times
        this.#log = log
    }

    async save(key: string, value: object, ends: number): Promise<void> {
        const until = Math.floor(ends / 1000)
        // When it ends is sealed too, for a store that gives a value for too long.
        const plain = Buffer.alloc(ENDS)
        plain.writeBigUInt64BE(BigInt(until))
        const nonce = randomBytes(NONCE)
        const cipher = createCipheriv(CIPHER, this.#key, nonce).setAAD(Buffer.from(key))
        const sealed = Buffer.concat([
            nonce,
            cipher.update(plain),
            cipher.update(JSON.stringify(value)),
            cipher.final(),
            cipher.getAuthTag(),
        ])
        await this.#ask(() => this.#store.put(key, sealed, new Date(until * 1000)))
    }

    /**
     * A value, or null when there is none. One that was sealed with another secret counts as none, so that people sign in
     * again. What is sealed was saved by this package, so it is what the caller saved there.
     */
    async load<T>(key: string): Promise<T | null> {
        const sealed = await this.#ask(() => this.#store.get(key))
        if (sealed === null) {
            return null
        }
        const plain = this.#open(key, Buffer.from(sealed))
        if (plain === null) {
            this.#log.warn('Something in the store was saved with another secret, and is left out.')

            return null
        }
        if (Number(plain.readBigUInt64BE()) * 1000 <= this.#times.now()) {
            return null
        }

        return JSON.parse(plain.toString('utf8', ENDS)) as T
    }

    #open(key: string, sealed: Buffer): Buffer | null {
        if (sealed.length < NONCE + ENDS + TAG) {
            return null
        }
        const decipher = createDecipheriv(CIPHER, this.#key, sealed.subarray(0, NONCE), { authTagLength: TAG })
            .setAAD(Buffer.from(key))
            .setAuthTag(sealed.subarray(-TAG))
        try {
            return Buffer.concat([decipher.update(sealed.subarray(NONCE, -TAG)), decipher.final()])
        } catch {
            return null
        }
    }

    /** Loads a value that works once. */
    async take<T>(key: string): Promise<T | null> {
        const value = await this.load<T>(key)

        return value !== null && (await this.delete(key)) ? value : null
    }

    delete(key: string): Promise<boolean> {
        return this.#ask(() => this.#store.delete(key))
    }

    keys(prefix: string): Promise<string[]> {
        return this.#ask(() => this.#store.keys(prefix))
    }

    claim(key: string, holder: string, milliseconds: number): Promise<boolean> {
        return this.#ask(() => this.#store.claim(key, holder, milliseconds / 1000))
    }

    async giveBack(key: string, holder: string): Promise<void> {
        try {
            await this.claim(key, holder, 0)
        } catch (error) {
            this.#log.warn(`A claim was not given back, and runs out by itself: ${whyOf(error)}`)
        }
    }

    /** Waits until this process has the key for itself, does the work, and gives the key back. */
    alone<T>(key: string, milliseconds: number, work: () => Promise<T>): Promise<T> {
        const busy = this.#alone(key, milliseconds, work).finally(() => this.#busy.delete(busy))
        this.#busy.add(busy)

        return busy
    }

    async #alone<T>(key: string, milliseconds: number, work: () => Promise<T>): Promise<T> {
        const holder = makeSecret()
        const until = performance.now() + 2 * milliseconds
        while (!(await this.claim(key, holder, milliseconds))) {
            if (performance.now() > until) {
                throw new StoreFailed('Another process has the claim for too long.')
            }
            await sleep(ASK_AGAIN)
        }
        try {
            return await work()
        } finally {
            await this.giveBack(key, holder)
        }
    }

    /** Waits for what is done alone, such as a renewal: when the process ended in the middle, the new tokens would be lost. */
    async finished(): Promise<void> {
        await Promise.allSettled(this.#busy)
    }

    async #ask<T>(question: () => Promise<T>): Promise<T> {
        try {
            // In a function of its own, as a store can also throw at once.
            return await within(STORE, (async () => await question())())
        } catch (error) {
            throw new StoreFailed(error)
        }
    }
}

/** Why something did not work, for the log. */
export function whyOf(error: unknown): string {
    return error instanceof StoreFailed ? error.why : String(error)
}
