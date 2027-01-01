import type { IncomingMessage } from 'node:http'
import { OAuthError, TradersPostError } from '@traderspost/sdk'
import type { Api } from './api.ts'
import type { Log } from './config.ts'
import type { Member } from './member.ts'
import { notReady, Refused, signInEnded } from './refused.ts'
import { RENEWAL, type Times } from './times.ts'
import { expired, type Registered, type Tokens, tokensOf } from './tokens.ts'
import { hashed, type Vault, whyOf } from './vault.ts'
import { sleep, Together } from './waiting.ts'

const SAVE_AGAIN = 500

/** A sign-in, as it is in the store. */
export interface Kept {
    app: Registered
    tokens: Tokens
    scopes: string[]
    ends: number
}

/** A device that is signed in, as this process knows it. The store has the truth. */
export class Session {
    readonly key: string
    readonly app: Registered
    readonly scopes: string[]
    readonly ends: number
    checked: number
    member: Member | undefined
    /** One that is over joins nobody. */
    over = false
    /** Looks up the person. */
    joining: Together<Member> | undefined
    #tokens: Tokens
    readonly #api: Api
    readonly #vault: Vault
    readonly #times: Times
    readonly #log: Log
    readonly #renewing = new Together(() => this.#renew())

    constructor(key: string, kept: Kept, api: Api, vault: Vault, times: Times, log: Log) {
        this.key = key
        this.app = kept.app
        this.scopes = kept.scopes
        this.ends = kept.ends
        this.checked = times.now()
        this.#tokens = kept.tokens
        this.#api = api
        this.#vault = vault
        this.#times = times
        this.#log = log
    }

    get at(): string {
        return `session/${this.key}`
    }

    get personAt(): string {
        return `person/${this.key}`
    }

    /**
     * The token for TradersPost, renewed when it is about to end. After a renewal the access token from before works until its
     * own end, so another process can go on with it.
     */
    async accessToken(): Promise<string> {
        return expired(this.#tokens, this.#times.now()) ? await this.#renewing.run() : this.#tokens.access
    }

    /** Only with the claim, as a refresh token works once. */
    #renew(): Promise<string> {
        return this.#vault.alone(`renew/${this.key}`, RENEWAL, async () => {
            const kept = await this.#vault.load<Kept>(this.at)
            if (kept === null) {
                throw signInEnded()
            }
            this.#tokens = kept.tokens
            if (!expired(this.#tokens, this.#times.now())) {
                return this.#tokens.access // another process renewed it
            }
            if (this.#tokens.refresh === '') {
                throw signInEnded()
            }
            this.#tokens = await this.#renewed(this.#tokens.refresh)
            await this.#save({ ...kept, tokens: this.#tokens })

            return this.#tokens.access
        })
    }

    async #renewed(refreshToken: string): Promise<Tokens> {
        try {
            return tokensOf(await this.#api.oauth(this.app).refresh({ refreshToken }))
        } catch (error) {
            const status = error instanceof OAuthError ? (error.status ?? 0) : 0
            if (status >= 400 && status < 500 && status !== 429) {
                await this.#vault.delete(this.at)
                throw signInEnded()
            }
            if (error instanceof TradersPostError) {
                // It is tried again at the next call. When TradersPost did renew it and only the answer was lost, that ends the
                // sign-in, which nobody could have used any more. When it did not, such as while it was down, nobody is signed
                // out.
                throw notReady(error.message)
            }
            throw error
        }
    }

    /** Keeps the new tokens. Without it the sign-in ends with this process, so it tries more than once. */
    async #save(kept: Kept): Promise<void> {
        for (let left = 2; ; left--) {
            try {
                return await this.#vault.save(this.at, kept, kept.ends)
            } catch (error) {
                if (left === 0) {
                    this.#log.error(
                        `New tokens were not saved, so somebody has to sign in again later: ${whyOf(error)}`,
                    )

                    return
                }
                await sleep(SAVE_AGAIN)
            }
        }
    }
}

/** The sign-ins. They are in the store, and those that this process used are here too. */
export class Sessions {
    readonly #known = new Map<string, Session>()
    readonly #api: Api
    readonly #vault: Vault
    readonly #times: Times
    readonly #log: Log
    readonly #left: (who: Session) => void

    /** `left` is told when a sign-in is over, or not wanted here any more. */
    constructor(api: Api, vault: Vault, times: Times, log: Log, left: (who: Session) => void) {
        this.#api = api
        this.#vault = vault
        this.#times = times
        this.#log = log
        this.#left = left
    }

    /** Who sent the request. It is a 401 when nobody is signed in. */
    async of(request: IncomingMessage): Promise<Session> {
        const token = /^Bearer +(\S+)$/i.exec(request.headers.authorization ?? '')?.[1]
        const who = token === undefined ? undefined : await this.find(hashed(token))
        if (who === undefined) {
            throw new Refused(401, 'unauthorized', 'Sign in first.')
        }

        return who
    }

    /** A sign-in by its key. What this process knows is compared with the store once a minute, or `atOnce`. */
    async find(key: string, atOnce = false): Promise<Session | undefined> {
        const who = this.#known.get(key)
        if (who !== undefined && who.ends <= this.#times.now()) {
            this.drop(who)

            return undefined
        }
        if (who !== undefined && !atOnce && this.#times.now() - who.checked < this.#times.checkEvery) {
            return who
        }
        let kept: Kept | null
        try {
            kept = await this.#vault.load<Kept>(`session/${key}`)
        } catch (error) {
            if (who === undefined || who.over) {
                throw error
            }
            this.#log.warn(`The store did not say whether a sign-in still counts, so it does: ${whyOf(error)}`)

            return who
        }
        if (kept !== null) {
            return this.remember(key, kept)
        }
        if (who !== undefined) {
            this.drop(who)
        }

        return undefined
    }

    /** Makes the one session of this process for a sign-in. Two would renew the same token. */
    remember(key: string, kept: Kept): Session {
        const known = this.#known.get(key)
        if (known !== undefined) {
            known.checked = this.#times.now()

            return known
        }
        for (const old of this.#known.values()) {
            if (old.ends <= this.#times.now()) {
                this.drop(old)
            }
        }
        const who = new Session(key, kept, this.#api, this.#vault, this.#times, this.#log)
        this.#known.set(key, who)

        return who
    }

    /** Ends a sign-in, here and in the store. The other processes find out within a minute. */
    async forget(who: Session): Promise<void> {
        for (const key of [who.at, who.personAt]) {
            try {
                await this.#vault.delete(key)
            } catch (error) {
                this.#log.warn(`A sign-in that is over is still in the store: ${whyOf(error)}`)
            }
        }
        this.drop(who)
    }

    /** Ends a sign-in in this process. */
    drop(who: Session): void {
        if (this.#known.get(who.key) === who) {
            this.#known.delete(who.key)
        }
        this.#left(who)
    }

    /** Those that this process knows, by their key in the store. */
    known(): Map<string, Session> {
        return new Map([...this.#known.values()].map(who => [who.at, who]))
    }
}
