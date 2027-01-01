import type { Person, Subscription } from './config.ts'
import { Line } from './line.ts'
import { OwnCode } from './own-code.ts'
import type { People } from './people.ts'
import { Refused, signInEnded } from './refused.ts'
import type { Session } from './sessions.ts'

export type Endpoint = 'market' | 'trading' | 'events'

const ENDPOINTS: Record<string, Endpoint> = {
    quotes: 'market',
    bars: 'market',
    orders: 'trading',
    positions: 'trading',
}

/** The connections a subscription is for. With channels of more than one, the SDK would make a connection for each. */
function endpointsOf(subscription: Subscription): Map<Endpoint, string[]> {
    const found = new Map<Endpoint, string[]>()
    for (const channel of subscription.channels ?? []) {
        const endpoint = ENDPOINTS[channel] ?? 'events'
        found.set(endpoint, [...(found.get(endpoint) ?? []), channel])
    }
    if (found.size === 0) {
        found.set('trading', []) // the SDK says what is wrong with it
    }

    return found
}

/** A person, as this process knows them: their sign-ins, their live data and your own code for them. */
export class Member {
    readonly people: People
    readonly key: string
    readonly person: Person
    readonly own: OwnCode
    sessions: Session[] = []
    over = false
    /** How many devices are connected here, and since when there are none. */
    #devices = 0
    #lastLeft = Number.NEGATIVE_INFINITY
    readonly #lines = new Map<Endpoint, Line>()
    /** What your own code asked for. */
    readonly #owned = new Map<Endpoint, Subscription[]>()

    constructor(people: People, key: string, accountId: string, name: string) {
        this.people = people
        this.key = key
        this.person = {
            accountId,
            name,
            client: people.api.client(async () => (await this.token()).token),
            subscribe: subscription => this.#subscribe(subscription),
        }
        this.own = new OwnCode(this)
    }

    /** Ends everything for the person in this process. */
    end(code: number, reason: string): void {
        this.over = true
        this.disconnect(code, reason)
        for (const line of this.#lines.values()) {
            line.stop()
        }
        this.own.look()
    }

    /** Disconnects the devices, or those of one sign-in. */
    disconnect(code: number, reason: string, of?: Session): void {
        for (const line of this.#lines.values()) {
            line.disconnect(code, reason, of)
        }
    }

    /** A token of any sign-in of the person that is not over. */
    async token(): Promise<{ token: string; who: Session }> {
        let last: unknown = signInEnded()
        for (const who of this.sessions) {
            if (who.ends <= this.people.times.now()) {
                this.people.sessions.drop(who)
                continue
            }
            try {
                return { token: await who.accessToken(), who }
            } catch (error) {
                last = error
                if (error instanceof Refused && error.status === 401) {
                    this.people.sessions.drop(who)
                }
            }
        }

        throw last
    }

    /** Puts a sign-in behind the others, so that another one is used first. */
    last(who: Session): void {
        if (this.sessions.includes(who)) {
            this.sessions = [...this.sessions.filter(one => one !== who), who]
        }
    }

    // --- Its live data -------------------------------------------------------------------------------------------------

    line(endpoint: Endpoint): Line {
        let line = this.#lines.get(endpoint)
        if (line === undefined) {
            line = new Line(this, endpoint)
            this.#lines.set(endpoint, line)
        }

        return line
    }

    arrived(): void {
        this.#devices++
        this.own.need()
    }

    deviceLeft(): void {
        this.#devices--
        this.#lastLeft = performance.now()
        this.#endSoon(this.#lastLeft)
    }

    /** What nobody needs any more ends a little later. */
    #endSoon(left: number): void {
        const { linger } = this.people.times
        setTimeout(
            () => {
                // A timer can be early, as it counts from before the work that set it.
                if (performance.now() - left < linger) {
                    this.#endSoon(left)
                } else {
                    this.#settle()
                    this.own.look()
                }
            },
            left + linger + 1 - performance.now(),
        ).unref()
    }

    /** Whether your own code should run for the person. */
    get wanted(): boolean {
        if (this.over) {
            return false
        }

        return (
            this.people.config.alwaysOn === true ||
            this.#devices > 0 ||
            performance.now() - this.#lastLeft < this.people.times.linger
        )
    }

    /** Ends the connections to TradersPost that nobody needs. */
    #settle(): void {
        for (const [endpoint, line] of this.#lines) {
            if (this.owned(endpoint).length === 0 && line.unused) {
                this.#lines.delete(endpoint)
                line.stop()
            }
        }
    }

    // --- What your own code asked for ----------------------------------------------------------------------------------

    #subscribe(subscription: Subscription): void {
        if (!this.own.runs) {
            this.people.log.warn(
                'Nothing was subscribed: your own code does not run for this person here. Subscribe in start.',
            )

            return
        }
        for (const [endpoint, channels] of endpointsOf(subscription)) {
            const part = { ...subscription, channels } as Subscription
            // A new line asks for all that is owned when it connects, so it is made first.
            const line = this.line(endpoint)
            line.subscribe(part)
            this.#owned.set(endpoint, [...this.owned(endpoint), part])
        }
    }

    owned(endpoint: Endpoint): Subscription[] {
        return this.#owned.get(endpoint) ?? []
    }

    ownCodeEnded(): void {
        this.#owned.clear()
        for (const line of this.#lines.values()) {
            line.unsubscribeOwned()
        }
        this.#settle()
    }
}
