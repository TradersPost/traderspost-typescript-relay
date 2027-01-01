import type { Message } from './config.ts'
import type { Member } from './member.ts'
import { STORE } from './times.ts'
import { hashed, makeSecret, whyOf } from './vault.ts'
import { Pause, TookTooLong, within } from './waiting.ts'

/** What it may be behind. */
const BEHIND = 8192

/** Your own code, while it runs here. It has a queue of its own, so slow code holds up no device. */
interface Running {
    stop: AbortController
    heard: Message[]
    more: Pause
    done: Promise<void>
}

/** Your own code runs for a person while it is wanted, and in one process at a time. */
export class OwnCode {
    readonly #member: Member
    readonly #claim: string
    readonly #holder = makeSecret()
    /** Whether somebody here sees to it that it runs, in this process or another. */
    #working = false
    #claimed = false
    readonly #next = new Pause()
    #running: Running | undefined

    constructor(member: Member) {
        this.#member = member
        this.#claim = `own/${hashed(member.key)}`
    }

    get runs(): boolean {
        return this.#running !== undefined
    }

    /** Sees to it that it runs somewhere. */
    need(): void {
        const { people, over } = this.#member
        if (people.config.start && people.config.happened && !this.#working && !over) {
            this.#working = true
            people.work(() => this.#work())
        }
    }

    /** Looks at once whether it is still wanted. */
    look(): void {
        this.#next.wake()
    }

    hear(message: Message): void {
        const running = this.#running
        if (running === undefined || running.stop.signal.aborted) {
            return
        }
        if (running.heard.length >= BEHIND) {
            this.#member.people.log.error(`Your own code is too slow: a message of type ${message.type} was dropped`)
        } else {
            running.heard.push(message)
            running.more.wake()
        }
    }

    /**
     * Goes on for as long as it is wanted. This process needs the claim. The others ask for the claim too, and get it when this
     * one gives it back or dies.
     */
    async #work(): Promise<void> {
        const { vault, times, log } = this.#member.people
        let claimedAt = 0
        for (;;) {
            if (!this.#member.wanted) {
                await this.#end()
                if (this.#member.wanted) {
                    continue
                }
                this.#working = false

                return
            }

            const asked = times.now()
            let mine: boolean
            try {
                mine = await vault.claim(this.#claim, this.#holder, times.claimLasts)
                this.#claimed = mine
                claimedAt = mine ? asked : claimedAt
            } catch (error) {
                log.warn(`The store did not say who runs your own code: ${whyOf(error)}`)
                // Nobody else gets the claim before it is over. It stops while there is time to ask once more.
                const longest = times.claimLasts - times.claimEvery - STORE
                mine = this.#running !== undefined && times.now() - claimedAt < longest
            }
            if (!mine) {
                await this.#end()
            } else if (this.#running === undefined && this.#member.wanted) {
                this.#begin()
            }
            await this.#next.wait(times.claimEvery)
        }
    }

    #begin(): void {
        const running: Running = {
            stop: new AbortController(),
            heard: [],
            more: new Pause(),
            done: Promise.resolve(),
        }
        this.#running = running
        running.done = this.#run(running)
    }

    async #run({ stop: { signal }, heard, more }: Running): Promise<void> {
        const { config } = this.#member.people
        const who = this.#member.person
        await this.#guard(signal, () => config.start?.(who, signal))
        while (!signal.aborted) {
            const message = heard.shift()
            if (message === undefined) {
                await more.wait()
            } else {
                await this.#guard(signal, () => config.happened?.(who, message, signal))
            }
        }
    }

    /**
     * Tells it to stop, and waits. What it does now may be an order, so it can finish that. The claim stays until it has
     * stopped: otherwise two processes could do the same.
     */
    async #end(): Promise<void> {
        const running = this.#running
        if (running !== undefined) {
            running.stop.abort()
            running.more.wake()
            while (!(await this.#stopped(running))) {
                await this.#keepClaim()
            }
            this.#running = undefined
            this.#member.ownCodeEnded()
        }
        if (this.#claimed) {
            this.#claimed = false
            await this.#member.people.vault.giveBack(this.#claim, this.#holder)
        }
    }

    async #stopped(running: Running): Promise<boolean> {
        try {
            await within(this.#member.people.times.claimEvery, running.done)

            return true
        } catch (error) {
            if (error instanceof TookTooLong) {
                return false
            }
            throw error
        }
    }

    async #keepClaim(): Promise<void> {
        const { vault, times, log } = this.#member.people
        let why = 'it has the claim'
        try {
            if (await vault.claim(this.#claim, this.#holder, times.claimLasts)) {
                return
            }
        } catch (error) {
            why = whyOf(error)
        }
        log.error(`Your own code is slow to stop, and may run in another process by now: ${why}`)
    }

    /** Keeps the server up when your own code fails. */
    async #guard(signal: AbortSignal, code: () => Promise<void> | void): Promise<void> {
        try {
            await code()
        } catch (error) {
            // What listens to the signal ends with an error of its own, as it should.
            if (!(signal.aborted && error instanceof Error && error.name === 'AbortError')) {
                this.#member.people.log.error('Your own code failed', error)
            }
        }
    }
}
