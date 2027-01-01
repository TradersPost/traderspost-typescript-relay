import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { type WebSocket, WebSocketServer } from 'ws'
import { Device } from './device.ts'
import { frameOf, isFrame } from './frame.ts'
import type { Endpoint } from './member.ts'
import type { People } from './people.ts'
import { notFound, Refused, tradersPostFailed } from './refused.ts'
import type { Session } from './sessions.ts'
import { written } from './times.ts'
import { hashed, makeSecret } from './vault.ts'
import { targetOf } from './web.ts'

const PROTOCOL = 'traderspost.v1'
/** A ticket opens one connection, soon after it was given. */
const TICKET_LASTS = 60_000
const LARGEST_COMMAND = 1 << 15
const ENDPOINTS: Endpoint[] = ['market', 'trading', 'events']

interface Ticket {
    session: string
    endpoint: string
}

/** Where the devices of people connect for live data. */
export class Devices {
    readonly #people: People
    readonly #address: string
    readonly #server = new WebSocketServer({
        noServer: true,
        clientTracking: false,
        maxPayload: LARGEST_COMMAND,
        // Prices are small.
        perMessageDeflate: false,
        handleProtocols: offered => (offered.has(PROTOCOL) ? PROTOCOL : false),
    })
    /** How many may be connected to this process. `serve()` sets it. */
    most = Number.POSITIVE_INFINITY
    count = 0

    constructor(people: People, address: string) {
        this.#people = people
        this.#address = address.replace(/\/+$/, '').replace(/^http/, 'ws')
    }

    /**
     * Answers the call that opens the live data. It went to TradersPost with the token of the device, so somebody who lost access
     * gets no further. Here the addresses and the tickets of TradersPost are replaced by those of this server. A ticket is in the
     * store, as the connection can go to another process than the question.
     */
    async session(who: Session, content: Buffer): Promise<Response> {
        const body = frameOf(content.toString())
        const theirs = body?.endpoints
        if (!isFrame(theirs)) {
            // Never passed on as it is: there can be tickets of TradersPost in it.
            throw tradersPostFailed()
        }
        const ends = this.#people.times.now() + TICKET_LASTS
        const endpoints: Record<string, object> = {}
        for (const endpoint of ENDPOINTS) {
            const about = theirs[endpoint]
            if (isFrame(about)) {
                const ticket = makeSecret()
                const kept: Ticket = { session: who.key, endpoint }
                await this.#people.vault.save(`ticket/${hashed(ticket)}`, kept, ends)
                endpoints[endpoint] = {
                    ...about,
                    url: `${this.#address}/stream/${endpoint}`,
                    ticket,
                    expires_at: written(ends),
                }
            }
        }

        return Response.json({ ...body, endpoints }, { status: 201, headers: { 'Cache-Control': 'no-store' } })
    }

    /**
     * The sign-in of a ticket, once, or undefined when it is not for this endpoint or too old, or the person signed out.
     */
    async take(ticket: string, endpoint: string): Promise<Session | undefined> {
        const one = await this.#people.vault.take<Ticket>(`ticket/${hashed(ticket)}`)

        return one?.endpoint === endpoint ? await this.#people.sessions.find(one.session, true) : undefined
    }

    /**
     * Where a device connects. A browser can send the ticket only as a protocol, and others send a header. It is not a cookie, so
     * any page may ask.
     */
    async connect(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
        const name = /^\/stream\/(.+)$/.exec(targetOf(request).path)?.[1]
        const endpoint = ENDPOINTS.find(one => one === name)
        if (endpoint === undefined) {
            throw notFound()
        }
        if (this.count >= this.most) {
            // The ticket is not used up.
            throw new Refused(503, 'too_many_connections', 'Try again in a moment.')
        }
        this.count++
        socket.once('close', () => this.count--)
        if (this.count === this.most) {
            this.#people.log.warn(`This process has ${this.count} devices, and takes no more`)
        }

        const offered = request.headers['sec-websocket-protocol']?.split(',').map(one => one.trim()) ?? []
        const ticket =
            offered.find(one => one.startsWith('ticket.'))?.slice('ticket.'.length) ??
            request.headers.authorization?.split(' ')[1] ??
            ''
        const who = await this.take(ticket, endpoint)
        if (who === undefined) {
            throw new Refused(401, 'unauthorized', 'Open a new streaming session.')
        }
        const member = await this.#people.joined(who)
        // From here to the end nothing else runs, so the person is still signed in.
        this.#server.handleUpgrade(request, socket, head, (device: WebSocket) => {
            new Device(who, member, endpoint, device, this)
        })
    }
}
