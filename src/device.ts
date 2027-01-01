import type { StreamSubscription } from '@traderspost/sdk'
import type { WebSocket } from 'ws'
import type { Devices } from './devices.ts'
import { type Frame, frameOf, isFrame, textIn } from './frame.ts'
import type { Line } from './line.ts'
import type { Endpoint, Member } from './member.ts'
import type { Session } from './sessions.ts'
import { written } from './times.ts'
import { makeSecret, whyOf } from './vault.ts'

/** The close codes of the stream of TradersPost. */
export const Close = {
    Usual: 1000,
    Protocol: 4400,
    SessionEnded: 4401,
    Removed: 4403,
    Idle: 4410,
    Restart: 4503,
    Behind: 4509,
}

/** A device shows this often that it may still see the account: TradersPost is asked with the token of that device. */
const LASTS = 15 * 60_000
/** A device pings every 20 seconds or so. */
const SILENT = 75_000
/** How long a device waits for the connection to TradersPost. */
const HELLO = 10_000
/** What a device may be behind before it is cut off. It then connects again and gets a snapshot. */
const MOST_UNSENT = 1024
/** TradersPost answers a repeated resync within 5 seconds with a refusal, and so does this server. */
const RESYNC_EVERY = 5_000

/** What a device subscribed to. */
export interface DeviceSubscription {
    device: Device
    /** What the device calls it. */
    id: string
    /** The id of the command of the device. */
    asked: unknown
    command: Frame
    standIn: string
    handle?: StreamSubscription
    /** The id of the command that the SDK sent for it, and the id that TradersPost gave it. A resync gives it others. */
    sent: string
    known: string
    again: boolean
    resynced: number
}

/** The connection of a device. To it this server looks like the stream of TradersPost. */
export class Device {
    readonly who: Session
    /** By what the device calls them. */
    readonly subscriptions = new Map<string, DeviceSubscription>()
    readonly #member: Member
    readonly #endpoint: Endpoint
    readonly #socket: WebSocket
    readonly #devices: Devices
    readonly #line: Line
    #greeted = false
    #over = false
    #count = 0
    /** Each device gets numbers of its own, without the gaps that the messages of others would leave. */
    readonly #numbers = new Map<string, number>()
    #unsent = 0
    #slow: NodeJS.Timeout | undefined
    /** It ends when TradersPost says nothing, and later when the device says nothing. */
    #silence: NodeJS.Timeout
    #expires: NodeJS.Timeout | undefined
    readonly #check: NodeJS.Timeout

    constructor(who: Session, member: Member, endpoint: Endpoint, socket: WebSocket, devices: Devices) {
        this.who = who
        this.#member = member
        this.#endpoint = endpoint
        this.#socket = socket
        this.#devices = devices
        socket.on('message', data => this.#read(String(data)))
        socket.on('close', () => this.end(Close.Usual, ''))
        socket.on('error', () => this.end(Close.Protocol, 'protocol_error'))
        // What it asks has to wait until it was greeted.
        socket.pause()
        this.#silence = setTimeout(() => this.end(Close.Restart, 'going_away'), HELLO).unref()
        this.#check = setInterval(() => void this.#stillSignedIn(), member.people.times.checkEvery).unref()
        member.arrived()
        this.#line = member.line(endpoint)
        this.#line.join(this)
    }

    /** Ends the connection, and says why before it closes, as TradersPost does. */
    end(code: number, reason: string): void {
        if (this.#over) {
            return
        }
        if (code !== Close.Usual) {
            this.write(
                frame('goodbye', undefined, {
                    reason,
                    ...(code === Close.Restart ? { reconnect_after_ms: 1000 } : {}),
                }),
            )
        }
        if (this.#over) {
            return // it was too slow even for that
        }
        this.#over = true
        for (const timer of [this.#slow, this.#silence, this.#expires, this.#check]) {
            clearTimeout(timer)
        }
        this.#line.leave(this)
        this.#member.deviceLeft()
        this.#socket.resume()
        this.#socket.close(code, reason)
        // One that does not even take the end is cut off.
        const cutOff = setTimeout(() => this.#socket.terminate(), this.#member.people.times.hangUp).unref()
        this.#socket.on('close', () => clearTimeout(cutOff))
    }

    /** Ends the device when its person signed out in another process. */
    async #stillSignedIn(): Promise<void> {
        try {
            await this.#member.people.sessions.find(this.who.key)
        } catch (error) {
            // It is asked again.
            this.#member.people.log.warn(`Nobody knows whether a device is still signed in: ${whyOf(error)}`)
        }
    }

    /** It may go on for a while, as it showed that it is still signed in. It says until when. */
    #renew(): string {
        clearTimeout(this.#expires)
        this.#expires = setTimeout(() => this.end(Close.SessionEnded, 'session_expired'), LASTS).unref()

        return written(Date.now() + LASTS)
    }

    // --- What the device asks ------------------------------------------------------------------------------------------

    /** Lets the device begin. It gets nothing before this, and what it asked waits until then. */
    greet(hello: Frame): void {
        this.#greeted = true
        clearTimeout(this.#silence)
        this.#silence = setTimeout(() => this.end(Close.Usual, ''), SILENT).unref()
        this.write({ ...hello, session_id: makeSecret(), expires_at: this.#renew() })
        this.#socket.resume()
    }

    #read(text: string): void {
        if (this.#over) {
            return
        }
        this.#silence.refresh()
        const asked = frameOf(text)
        if (asked === undefined) {
            this.end(Close.Protocol, 'protocol_error')
        } else {
            this.#do(asked)
        }
    }

    #do(asked: Frame): void {
        const { id } = asked
        switch (asked.op) {
            case 'visibility':
                break
            case 'ping':
                this.write(frame('pong', id))
                break
            case 'reauthorize':
                void this.#reauthorize(id, textIn(asked, 'ticket'))
                break
            case 'subscribe':
                this.#ask({
                    device: this,
                    id: `sub-${++this.#count}`,
                    asked: id,
                    command: asked,
                    standIn: '',
                    sent: '',
                    known: '',
                    again: false,
                    resynced: 0,
                })
                break
            case 'unsubscribe':
            case 'resync': {
                const one = this.subscriptions.get(textIn(asked, 'subscription_id'))
                if (one === undefined) {
                    this.#refuse(id, 'not_found', 'There is no such subscription.')
                } else if (asked.op === 'resync') {
                    this.#resync(id, one)
                } else {
                    this.#line.unsubscribe(one)
                    this.write(frame('unsubscribed', id, { subscription_id: one.id }))
                }
                break
            }
            default:
                this.#refuse(id, 'invalid_command', 'This server does not know this command.')
        }
    }

    #ask(one: DeviceSubscription): void {
        if (!this.#line.ask(one)) {
            this.end(Close.Restart, 'going_away')
        }
    }

    /** Subscribes once more, which brings a snapshot for this device alone. */
    #resync(id: unknown, one: DeviceSubscription): void {
        if (one.again && performance.now() - one.resynced < RESYNC_EVERY) {
            this.#refuse(id, 'rate_limited', 'Wait 5 seconds between two of these.')

            return
        }
        this.#line.unsubscribe(one)
        one.again = true
        one.resynced = performance.now()
        this.#ask(one)
    }

    async #reauthorize(id: unknown, ticket: string): Promise<void> {
        let who: Session | undefined
        try {
            who = await this.#devices.take(ticket, this.#endpoint)
        } catch (error) {
            this.#member.people.log.warn(`A device could not show that it is still signed in: ${whyOf(error)}`)
        }
        if (this.#over) {
            return
        }
        if (who !== this.who) {
            this.#refuse(id, 'invalid_ticket', 'Open a new streaming session.')
        } else {
            this.write(frame('reauthorized', id, { expires_at: this.#renew() }))
        }
    }

    // --- What the device gets ------------------------------------------------------------------------------------------

    #refuse(id: unknown, code: string, message: string): void {
        this.write(frame('error', id, { code, message }))
    }

    /** Gives orders and positions the next number of their account. The parts of a snapshot share one. */
    numbered(message: Frame): Frame {
        if (message.seq === undefined || message.seq === null) {
            return message
        }
        const context = isFrame(message.context) ? message.context : {}
        const key = `${context.connection_account_id} ${context.mode} ${message.channel}`
        const { part } = message
        let seq = this.#numbers.get(key) ?? 0
        if (typeof part !== 'number' || part < 2) {
            this.#numbers.set(key, ++seq)
        }

        return { ...message, seq }
    }

    /** It never waits: one slow device must not hold up the others. */
    write(message: Frame): void {
        if (this.#over || !this.#greeted) {
            return
        }
        if (this.#unsent >= MOST_UNSENT) {
            this.#unsent = 0 // there is room for the goodbye
            this.end(Close.Behind, 'slow_consumer')

            return
        }
        if (this.#unsent++ === 0) {
            this.#slow = setTimeout(
                () => this.end(Close.Behind, 'slow_consumer'),
                this.#member.people.times.slowestWrite,
            ).unref()
        }
        this.#socket.send(JSON.stringify(message), () => {
            if (--this.#unsent === 0 || this.#over) {
                clearTimeout(this.#slow)
            } else {
                this.#slow?.refresh()
            }
        })
    }
}

/** A message of this server itself. It has the id of the command that it answers. */
function frame(type: string, id?: unknown, more: Frame = {}): Frame {
    const answers = id === undefined || id === null || id === '' ? {} : { id }

    return { type, ts: written(Date.now()), ...answers, ...more }
}
