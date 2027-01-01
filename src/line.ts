import {
    AuthenticationError,
    appEvents,
    type Stream,
    StreamClosedError,
    type StreamSubscription,
} from '@traderspost/sdk'
import type { Message, Subscription } from './config.ts'
import { Close, type Device, type DeviceSubscription } from './device.ts'
import { type Frame, frameOf, textIn } from './frame.ts'
import type { Endpoint, Member } from './member.ts'
import type { Session } from './sessions.ts'
import { type Listener, tapped } from './tap.ts'
import { Pause } from './waiting.ts'

const LONGEST_WAIT = 30_000
const STAND_IN = 'traderspost-relay-'

/** What the SDK is told to subscribe to for a device. What the device asked for goes out in its place. */
function standIn(endpoint: Endpoint, name: string): Subscription {
    switch (endpoint) {
        case 'market':
            return { channels: ['quotes'], symbols: [name] }
        case 'trading':
            return { channels: ['orders'], events: [name] }
        case 'events':
            return appEvents([name])
    }
}

/** The name of the stand-in in a command of the SDK, or undefined when your own code asked for it. */
function standInOf(command: Frame): string | undefined {
    return [command.symbols, command.events, command.channels]
        .flat()
        .find((name): name is string => typeof name === 'string' && name.startsWith(STAND_IN))
}

/**
 * One connection to TradersPost, for one kind of data of one person. All devices of the person on this process and your own code
 * share it. What a device subscribes to stays its own, so TradersPost sends each its own snapshot. Your own code gets the
 * messages of the SDK. The devices get the messages as they came, see `tapped()`.
 */
export class Line implements Listener {
    readonly #member: Member
    readonly #endpoint: Endpoint
    #stream: Stream | undefined
    #stopped = false
    readonly #again = new Pause()
    /** The sign-in whose token this connection was opened with. */
    #using: Session | undefined
    /** What TradersPost said when it greeted this server. */
    #hello: Frame | undefined
    readonly #devices = new Set<Device>()
    #lastLeft = Number.NEGATIVE_INFINITY
    #count = 0
    /** The subscriptions of devices: by their stand-in, by the id of the command that the SDK sent, and by the id that TradersPost gave them. */
    readonly #asked = new Map<string, DeviceSubscription>()
    readonly #sent = new Map<string, DeviceSubscription>()
    readonly #known = new Map<string, DeviceSubscription>()
    /** And those of your own code, also by the id of the command and by the id that TradersPost gave them. */
    #owned: StreamSubscription[] = []
    readonly #own = new Set<string>()
    readonly #ownKnown = new Set<string>()

    constructor(member: Member, endpoint: Endpoint) {
        this.#member = member
        this.#endpoint = endpoint
        member.people.work(() => this.#run())
    }

    stop(): void {
        this.#stopped = true
        this.#again.wake()
        void this.#stream?.close()
    }

    /**
     * Keeps the connection. The SDK connects again by itself, and this does when the SDK gives up, such as when the sign-in it
     * used is over.
     */
    async #run(): Promise<void> {
        for (let failures = 0; !this.#stopped; failures++) {
            const started = performance.now()
            try {
                await this.#connected()
            } catch (error) {
                if (!this.#stopped) {
                    this.#member.people.log.warn(`The ${this.#endpoint} connection to TradersPost ended: ${error}`)
                    await this.#another(error)
                }
            }
            this.#stream = undefined
            this.disconnect(Close.Restart, 'going_away')
            if (performance.now() - started > LONGEST_WAIT) {
                failures = 0
            }
            if (!this.#stopped) {
                await this.#again.wait(Math.min(LONGEST_WAIT, 1000 * 2 ** failures))
            }
        }
    }

    async #connected(): Promise<void> {
        const { people } = this.#member
        const client = people.api.client(async () => {
            const { token, who } = await this.#member.token()
            this.#using = who

            return token
        })
        const stream = client.stream({
            webSocket: tapped(this),
            ticketIn: 'header',
            onListenerError: error => people.log.error('This server has a fault', error),
        })
        stream.on('*', message => this.#take(message))
        // The SDK ends a stream when its last subscription was refused. A device first connects and then subscribes, so there is
        // one that is never sent.
        stream.subscribe(standIn(this.#endpoint, `${STAND_IN}nobody`))
        this.#own.clear()
        this.#owned = this.#member.owned(this.#endpoint).map(one => stream.subscribe(one))
        this.#stream = stream
        await stream.start()
    }

    /** Moves on to another sign-in of the person when TradersPost does not take this one any more. */
    async #another(error: unknown): Promise<void> {
        if (this.#using === undefined) {
            return
        }
        if (error instanceof AuthenticationError) {
            await this.#member.people.sessions.forget(this.#using)
        } else if (error instanceof StreamClosedError) {
            this.#member.last(this.#using)
        }
    }

    /**
     * The gateway did not take a ticket. That says nothing of the sign-in, which the API took a moment ago: nobody is signed out,
     * and the next try is with another one.
     */
    refused(status: number): void {
        if (status === 401 && this.#using !== undefined) {
            this.#member.last(this.#using)
        }
    }

    // --- For your own code ---------------------------------------------------------------------------------------------

    /** Without a stream it is asked for when there is one. */
    subscribe(one: Subscription): void {
        if (this.#stream !== undefined && !this.#stopped) {
            this.#owned.push(this.#stream.subscribe(one))
        }
    }

    unsubscribeOwned(): void {
        for (const one of this.#owned) {
            one.unsubscribe()
        }
        this.#owned = []
        this.#own.clear()
        this.#ownKnown.clear()
    }

    #take(message: Message): void {
        if (message.type === 'stream.reconnecting') {
            this.#member.people.log.warn(
                `The ${this.#endpoint} connection to TradersPost was lost, and is made again: ${message.error ?? message.code}`,
            )
            // The devices would think that they are connected, with prices that are old. They connect again, and get a snapshot.
            if (message.code === Close.Idle) {
                this.disconnect(Close.Idle, 'idle')
            } else {
                this.disconnect(Close.Restart, 'going_away')
            }
        } else if (message.type === 'subscribed') {
            if (message.id !== undefined && this.#own.has(message.id)) {
                this.#ownKnown.add(message.subscriptionId)
            }
        } else if (this.#ownKnown.size > 0 && this.#isOwn(message)) {
            this.#member.own.hear(message)
        }
    }

    #isOwn(message: Message): boolean {
        if (message.type === 'access.changed') {
            return true
        }

        return (
            'subscriptions' in message &&
            Array.isArray(message.subscriptions) &&
            message.subscriptions.some(id => this.#ownKnown.has(id))
        )
    }

    // --- For the devices -----------------------------------------------------------------------------------------------

    /** The device is greeted when TradersPost has greeted this server, and gets nothing before. */
    join(device: Device): void {
        this.#devices.add(device)
        if (this.#hello !== undefined) {
            device.greet(this.#hello)
        }
    }

    leave(device: Device): void {
        this.#devices.delete(device)
        for (const one of device.subscriptions.values()) {
            this.unsubscribe(one)
        }
        this.#lastLeft = performance.now()
    }

    get unused(): boolean {
        return this.#devices.size === 0 && performance.now() - this.#lastLeft >= this.#member.people.times.linger
    }

    /** Disconnects the devices, or those of one sign-in. */
    disconnect(code: number, reason: string, of?: Session): void {
        for (const device of this.#devices) {
            if (of === undefined || device.who === of) {
                device.end(code, reason)
            }
        }
        if (of === undefined) {
            // What TradersPost called them ends with the connection.
            this.#known.clear()
            this.#sent.clear()
            this.#ownKnown.clear()
            this.#hello = undefined
        }
    }

    /** Subscribes for a device, or once more for a resync. It says false when the connection was lost. */
    ask(one: DeviceSubscription): boolean {
        if (this.#stream === undefined || this.#hello === undefined || this.#stopped) {
            return false
        }
        one.standIn = `${STAND_IN}${++this.#count}`
        one.device.subscriptions.set(one.id, one)
        this.#asked.set(one.standIn, one)
        one.handle = this.#stream.subscribe(standIn(this.#endpoint, one.standIn))

        return true
    }

    unsubscribe(one: DeviceSubscription): void {
        one.handle?.unsubscribe()
        this.#asked.delete(one.standIn)
        this.#sent.delete(one.sent)
        this.#known.delete(one.known)
        one.device.subscriptions.delete(one.id)
    }

    command(text: string): string | undefined {
        const command = frameOf(text) ?? {}
        if (command.op !== 'subscribe') {
            return text
        }
        const id = textIn(command, 'id')
        const name = standInOf(command)
        if (name === undefined) {
            this.#own.add(id)

            return text
        }
        const one = this.#asked.get(name)
        if (one === undefined) {
            return undefined
        }
        one.sent = id
        this.#sent.set(id, one)

        return JSON.stringify({ ...one.command, id })
    }

    heard(text: string): string {
        const frame = frameOf(text)
        if (frame === undefined) {
            return text
        }
        switch (frame.type) {
            case 'hello':
                this.#hello = frame
                for (const device of this.#devices) {
                    device.greet(frame)
                }
                break
            case 'subscribed':
                this.#subscribed(frame)

                // The SDK needs the ids. Without them it cannot unsubscribe, and it drops them when it cannot read something else
                // in there.
                return JSON.stringify({
                    type: frame.type,
                    id: frame.id,
                    subscription_id: frame.subscription_id,
                })
            case 'error':
                this.#refused(frame)
                break
            case 'unsubscribed':
                this.#unsubscribed(frame)
                break
            case 'pong':
            case 'reauthorized':
            case 'goodbye':
                break
            case 'access.changed':
                for (const device of this.#devices) {
                    device.write(frame)
                }
                break
            default:
                this.#event(frame)
        }

        return text
    }

    #subscribed(frame: Frame): void {
        const one = this.#sent.get(textIn(frame, 'id'))
        if (one === undefined) {
            return
        }
        one.known = textIn(frame, 'subscription_id')
        this.#known.set(one.known, one)
        // After a resync the device has its answer from the first time.
        if (!one.again) {
            one.device.write({ ...frame, id: one.asked, subscription_id: one.id })
        }
    }

    #refused(frame: Frame): void {
        const one = this.#sent.get(textIn(frame, 'id'))
        if (one === undefined) {
            this.#member.people.log.warn(`TradersPost refused something: ${textIn(frame, 'message')}`)

            return
        }
        this.unsubscribe(one)
        one.device.write({ ...frame, id: one.asked })
    }

    /** Only one that ended by itself is news: the others were asked for, and are answered already. */
    #unsubscribed(frame: Frame): void {
        const one = this.#known.get(textIn(frame, 'subscription_id'))
        if (one !== undefined) {
            this.unsubscribe(one)
            const { id: _, ...rest } = frame
            one.device.write({ ...rest, subscription_id: one.id })
        }
    }

    #event(frame: Frame): void {
        const ids = frame.subscriptions
        const theirs = new Map<Device, DeviceSubscription[]>()
        for (const id of Array.isArray(ids) ? ids : []) {
            const one = this.#known.get(id)
            if (one !== undefined) {
                theirs.set(one.device, [...(theirs.get(one.device) ?? []), one])
            }
        }
        for (const [device, mine] of theirs) {
            const more = mine.some(one => one.again) && isFirst(frame) ? { reason: 'client_requested' } : {}
            device.write(device.numbered({ ...frame, subscriptions: mine.map(one => one.id), ...more }))
        }
    }
}

/**
 * Whether it is the snapshot that comes with a subscription. After a resync, which subscribes once more, the device asked for
 * it. The snapshots that come later have reasons of their own.
 */
function isFirst(frame: Frame): boolean {
    return frame.type === 'snapshot' && ['subscribe', 'subscribed'].includes(textIn(frame, 'reason'))
}
