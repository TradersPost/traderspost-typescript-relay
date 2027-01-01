/** A pretend TradersPost. */

import { once } from 'node:events'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { text } from 'node:stream/consumers'
import { type WebSocket, WebSocketServer } from 'ws'
import type { Frame } from '../src/frame.ts'
import { until } from './until.ts'

export const ACCOUNT =
    '{"id": "00000000-0000-4000-b000-000000000001", "name": "Test account", "status": "paid", "timezone": "America/New_York", "is_active": true}'

/** Listens on a free port, and says where. */
export async function listen(server: Server): Promise<string> {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')

    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** When a session or a ticket ends. */
const soon = (): string => new Date(Date.now() + 15 * 60_000).toISOString()

/** TradersPost's end of a live connection. */
export class FakeSocket {
    readonly endpoint: string
    readonly token: string
    /** A name that it refuses. */
    refuses = ''
    over = false
    readonly #socket: WebSocket
    readonly #asked: Frame[] = []
    #count = 0

    constructor(socket: WebSocket, endpoint: string, token: string, greets: boolean) {
        this.endpoint = endpoint
        this.token = token
        this.#socket = socket
        socket.on('message', data => this.#take(JSON.parse(String(data))))
        socket.on('close', () => {
            this.over = true
        })
        if (greets) {
            this.hello()
        }
    }

    hello(): void {
        this.say({
            type: 'hello',
            protocol: 'traderspost.stream.v1',
            session_id: 'theirs',
            expires_at: soon(),
            heartbeat_interval_ms: 25000,
            limits: { max_subscriptions: 25, max_symbols: 100, max_message_bytes: 16384 },
            accounts: [],
            sources: [],
        })
    }

    #take(asked: Frame): void {
        if (asked.op === 'subscribe') {
            if (JSON.stringify(asked.channels) === JSON.stringify([this.refuses])) {
                this.say({ type: 'error', id: asked.id, code: 'not_found', message: 'No such thing.' })
            } else {
                asked.given = `theirs-${++this.#count}`
                this.say({
                    type: 'subscribed',
                    id: asked.id,
                    subscription_id: asked.given,
                    channels: asked.channels,
                    // Less than the SDK expects.
                    accounts: [{ connection_account_id: 'a', state: 'active' }],
                    sources: [],
                })
            }
        }
        this.#asked.push(asked)
    }

    say(message: Frame | string): void {
        this.#socket.send(typeof message === 'string' ? message : JSON.stringify(message))
    }

    /** The next command of this kind that the server sent. */
    async next(op: string): Promise<Frame> {
        const found = await until(() => this.#asked.find(one => one.op === op), `the command ${op}`)
        this.#asked.splice(0, this.#asked.indexOf(found) + 1)

        return found
    }

    /** The id of the next subscription. */
    async subscribed(): Promise<string> {
        return String((await this.next('subscribe')).given)
    }

    close(code = 1011): void {
        this.#socket.close(code)
    }

    /** Waits until the server has closed it. */
    async ended(): Promise<void> {
        await until(() => this.over, 'the connection ends')
    }
}

export interface Call {
    path: string
    target: string
    token: string
    key: string | undefined
    cookie: string | undefined
    body: string
}

/**
 * Each sign-in and each renewal gives new tokens, and a refresh token works once. It writes down what it was asked, and does what
 * the test says.
 */
export class FakeTradersPost {
    address = ''
    readonly calls: Call[] = []
    readonly refreshTokens = new Set<string>()
    lasts = 3600
    /** It hangs up, is too busy to renew, or refuses every token. */
    silent = false
    busy = false
    closed = false
    /** It takes a renewal, and the answer is lost. */
    lost = false
    /** Tokens that open no live data any more, and tickets that the gateway does not take. */
    refused = new Set<string>()
    refusedTickets = new Set<string>()
    /** How often the gateway refused one. */
    handshakes = 0
    /** Its answer to the call that opens live data. */
    odd = ''
    greets = true
    readonly sockets: FakeSocket[] = []
    #count = 0
    readonly #server = createServer((request, response) => void this.#answer(request, response))
    readonly #live = new WebSocketServer({ noServer: true })

    async start(): Promise<void> {
        this.#server.on('upgrade', (request, socket, head) => {
            const token = (request.headers.authorization ?? '').slice('Bearer '.length)
            if (this.refusedTickets.has(token)) {
                this.handshakes++
                socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')

                return
            }
            this.#live.handleUpgrade(request, socket, head, one => {
                this.sockets.push(new FakeSocket(one, (request.url ?? '').replace('/socket/', ''), token, this.greets))
            })
        })
        this.address = await listen(this.#server)
    }

    stop(): void {
        for (const one of this.#live.clients) {
            one.terminate()
        }
        this.#server.close()
        this.#server.closeAllConnections()
    }

    async #answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const target = request.url ?? ''
        const call: Call = {
            path: target.split('?')[0] ?? '',
            target,
            token: (request.headers.authorization ?? '').slice('Bearer '.length),
            key: request.headers['idempotency-key']?.toString(),
            cookie: request.headers.cookie,
            body: await text(request),
        }
        this.calls.push(call)
        const answer = this.#about(call)
        if (answer === undefined) {
            request.socket.destroy()

            return
        }
        const [status, body, type = 'application/json'] = answer
        response.writeHead(status, { 'Content-Type': type, 'Set-Cookie': 'theirs=1' }).end(body)
    }

    #about({ path, target, token, body }: Call): [number, string, string?] | undefined {
        const form = new URLSearchParams(body)
        const renewal = form.get('grant_type') === 'refresh_token'
        const refresh = form.get('refresh_token') ?? ''
        if (path === '/.well-known/oauth-authorization-server') {
            return [
                200,
                JSON.stringify({
                    issuer: this.address,
                    authorization_endpoint: `${this.address}/oauth/authorize`,
                    token_endpoint: `${this.address}/oauth/token`,
                    registration_endpoint: `${this.address}/oauth/register`,
                    revocation_endpoint: `${this.address}/oauth/revoke`,
                }),
            ]
        }
        if (path === '/oauth/register') {
            return [201, '{"client_id": "tp-app"}']
        }
        if (path === '/oauth/revoke') {
            return [200, '']
        }
        if (this.silent && (renewal || path !== '/oauth/token')) {
            return undefined
        }
        if (path === '/oauth/token') {
            if (renewal && this.busy) {
                return [429, '{"error": "temporarily_unavailable"}']
            }

            return renewal && !this.refreshTokens.has(refresh)
                ? [400, '{"error": "invalid_grant"}']
                : this.#tokens(refresh)
        }
        if (this.closed) {
            const over = { type: 'about:blank', title: 'Over', status: 401, code: 'unauthorized', detail: 'Over.' }

            return [401, JSON.stringify(over), 'application/problem+json']
        }
        if (path === '/v1/account') {
            return [200, ACCOUNT]
        }
        if (path === '/v1/streaming/sessions') {
            return this.#session(token)
        }

        return path.endsWith('/orders') ? [201, '{"order": {"id": "o1"}}'] : [200, JSON.stringify({ asked: target })]
    }

    #tokens(refresh: string): [number, string] | undefined {
        this.refreshTokens.delete(refresh)
        this.#count++
        this.refreshTokens.add(`refresh-${this.#count}`)
        if (this.lost) {
            return undefined
        }

        return [
            200,
            JSON.stringify({
                access_token: `access-${this.#count}`,
                refresh_token: `refresh-${this.#count}`,
                expires_in: this.lasts,
                scope: 'read:account',
            }),
        ]
    }

    #session(token: string): [number, string] {
        if (this.refused.has(token)) {
            return [401, '{"status": 401, "code": "invalid_token", "detail": "Over."}']
        }
        if (this.odd !== '') {
            return [201, this.odd]
        }
        const at = this.address.replace('http:', 'ws:')
        const endpoint = (name: string): object => ({
            url: `${at}/socket/${name}`,
            ticket: token,
            expires_at: soon(),
        })

        return [
            201,
            JSON.stringify({
                subprotocol: 'traderspost.v1',
                endpoints: { market: endpoint('market'), trading: endpoint('trading') },
                accounts: [],
                extra: {},
                limits: { max_connections: 2, max_subscriptions: 25, max_symbols: 100, max_message_bytes: 16384 },
            }),
        ]
    }

    to(path: string): Call[] {
        return this.calls.filter(one => one.path === path)
    }

    connections(endpoint: string): number {
        return this.sockets.filter(one => one.endpoint === endpoint).length
    }

    /** The connection to an endpoint that came as number `n`, from 1. */
    async socket(endpoint: string, n: number): Promise<FakeSocket> {
        return await until(
            () => this.sockets.filter(one => one.endpoint === endpoint)[n - 1],
            `connection ${n} to ${endpoint}`,
        )
    }
}
