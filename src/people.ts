import { AuthenticationError } from '@traderspost/sdk'
import type { Api } from './api.ts'
import type { Config, Log } from './config.ts'
import { Close } from './device.ts'
import { Member } from './member.ts'
import { notReady, signInEnded } from './refused.ts'
import { type Session, Sessions } from './sessions.ts'
import type { Times } from './times.ts'
import { type Vault, whyOf } from './vault.ts'
import { Pause, Together } from './waiting.ts'

/** Who is there. Two sign-ins share only when they are for the same account and with the same permissions. */
export class People {
    readonly config: Config
    readonly api: Api
    readonly vault: Vault
    readonly times: Times
    readonly log: Log
    readonly sessions: Sessions
    stopped = false
    readonly #members = new Map<string, Member>()
    /** What must end before the process does. */
    readonly #working = new Set<Promise<void>>()
    readonly #nextLook = new Pause()
    #watching = false

    constructor(config: Config, api: Api, vault: Vault, times: Times, log: Log) {
        this.config = config
        this.api = api
        this.vault = vault
        this.times = times
        this.log = log
        this.sessions = new Sessions(api, vault, times, log, who => this.#left(who))
    }

    start(): void {
        if (this.config.alwaysOn && !this.#watching && !this.stopped) {
            this.#watching = true
            this.work(() => this.#watch())
        }
    }

    /** Ends all live data, and tells your own code to stop. */
    close(): void {
        this.stopped = true
        this.#nextLook.wake()
        for (const member of this.#members.values()) {
            member.end(Close.Restart, 'going_away')
        }
    }

    /** Waits until your own code has stopped. */
    async stop(): Promise<void> {
        this.close()
        while (this.#working.size > 0) {
            await Promise.all(this.#working)
        }
        await this.vault.finished()
    }

    /** Does something next to the rest. The server waits for it at the end. */
    work(what: () => Promise<void>): void {
        const working = what()
            .catch(error => this.log.error('This server has a fault, and something does not run for somebody', error))
            .finally(() => this.#working.delete(working))
        this.#working.add(working)
    }

    // --- The person of a sign-in ---------------------------------------------------------------------------------------

    async joined(who: Session): Promise<Member> {
        if (who.over) {
            throw signInEnded()
        }
        if (this.stopped) {
            throw notReady()
        }
        if (who.member !== undefined) {
            return who.member
        }
        who.joining ??= new Together(() => this.#join(who))

        return await who.joining.run()
    }

    /** For a server that is always on, which has nobody that waits for it. */
    joinSoon(who: Session): void {
        if (who.member === undefined && !this.stopped) {
            this.work(async () => {
                try {
                    await this.joined(who)
                } catch (error) {
                    if (error instanceof AuthenticationError) {
                        await this.sessions.forget(who)
                    } else if (!this.stopped) {
                        this.log.warn(
                            `Your own code does not run yet for somebody, and is tried again: ${whyOf(error)}`,
                        )
                    }
                }
            })
        }
    }

    async #join(who: Session): Promise<Member> {
        const account = (await this.vault.load<{ id: string; name: string }>(who.personAt)) ?? (await this.#ask(who))
        // It can have ended meanwhile.
        if (who.over) {
            throw signInEnded()
        }
        if (this.stopped) {
            throw notReady()
        }
        const key = `${account.id} ${[...who.scopes].sort().join(' ')}`
        let member = this.#members.get(key)
        if (member === undefined) {
            member = new Member(this, key, account.id, account.name)
            this.#members.set(key, member)
        }
        member.sessions.push(who)
        who.member = member
        if (this.config.alwaysOn) {
            member.own.need()
        }

        return member
    }

    /** Asked once for a sign-in, and then in the store. */
    async #ask(who: Session): Promise<{ id: string; name: string }> {
        const { id, name } = await this.api.client(() => who.accessToken()).account.get()
        const account = { id, name: name ?? '' }
        await this.vault.save(who.personAt, account, who.ends)

        return account
    }

    /**
     * Ends the live data of a sign-in. The other devices of the person go on, and nothing is left when there are none.
     */
    #left(who: Session): void {
        who.over = true
        const { member } = who
        if (member === undefined) {
            return
        }
        who.member = undefined
        member.sessions = member.sessions.filter(one => one !== who)
        member.disconnect(Close.Removed, 'access_removed', who)
        if (member.sessions.length === 0) {
            this.#members.delete(member.key)
            member.end(Close.Removed, 'access_removed')
        }
    }

    // --- Always on -----------------------------------------------------------------------------------------------------

    /**
     * Finds everybody who is signed in, when the server starts and then once a minute, as they may have signed in or out in
     * another process.
     */
    async #watch(): Promise<void> {
        while (!this.stopped) {
            try {
                await this.#look()
            } catch (error) {
                this.log.warn(`The store did not say who is signed in: ${whyOf(error)}`)
            }
            await this.#nextLook.wait(this.times.checkEvery)
        }
    }

    async #look(): Promise<void> {
        // Those that are known before the store is asked: one that comes meanwhile is not gone.
        const gone = this.sessions.known()
        for (const key of await this.vault.keys('session/')) {
            gone.delete(key)
            const who = await this.sessions.find(key.slice('session/'.length))
            if (who !== undefined) {
                this.joinSoon(who)
            }
        }
        for (const who of gone.values()) {
            this.sessions.drop(who)
        }
    }
}
