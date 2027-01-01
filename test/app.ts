/** One process of an app, and the client that calls it. */

import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { buffer } from 'node:stream/consumers'
import { codeChallenge, Scope } from '@traderspost/sdk'
import { WebSocket } from 'ws'
import type { Frame } from '../src/frame.ts'
import { type Allow, type Config, type Log, MemoryStore, Relay, type Store } from '../src/index.ts'
import type { FakeTradersPost } from './fake.ts'
import { until } from './until.ts'

export const CLIENT = 'com.example.app://signed-in'
export const SECRET = '0123456789abcdef0123456789abcdef'
const VERIFIER = 'v'.repeat(43)

export interface Answer {
    status: number
    headers: Record<string, string | string[] | undefined>
    text: string
}

/** What stands in the address that the answer sends the person to. */
export function told(answer: Answer, name: string): string {
    return new URL(String(answer.headers.location)).searchParams.get(name) ?? ''
}

export const json = (answer: Answer): Frame => JSON.parse(answer.text)

/** The live connection of a device. */
export class Phone {
    readonly socket: WebSocket
    readonly got: string[] = []
    code: number | undefined

    constructor(socket: WebSocket) {
        this.socket = socket
        socket.on('message', data => this.got.push(String(data)))
        socket.on('close', code => {
            this.code = code
        })
        socket.on('error', () => undefined)
    }

    async text(): Promise<string> {
        await until(() => this.got.length > 0, 'a message to the device')

        return this.got.shift() ?? ''
    }

    async next(): Promise<Frame> {
        return JSON.parse(await this.text())
    }

    ask(command: Frame): void {
        this.socket.send(JSON.stringify(command))
    }

    async subscribe(channels: string[], more: Frame = {}): Promise<string> {
        this.ask({ op: 'subscribe', id: 'mine', channels, ...more })
        const got = await this.next()
        assert.deepEqual([got.type, got.id], ['subscribed', 'mine'])

        return String(got.subscription_id)
    }

    /** Waits for the end, and says with which code. */
    async closed(): Promise<number> {
        return await until(() => this.code, 'the connection of the device ends')
    }

    close(): void {
        this.socket.close()
    }
}

export interface How extends Partial<Config> {
    more?: Allow[]
}

/** The device was refused before it was connected. */
export class NotConnected extends Error {
    readonly status: number

    constructor(status: number) {
        super(`HTTP ${status}`)
        this.status = status
    }
}

/** Those with the same store and secret share the sign-ins. */
export class App {
    readonly fake: FakeTradersPost
    readonly relay: Relay
    readonly logged: string[] = []
    readonly #server: Server
    readonly #phones: Phone[] = []

    private constructor(fake: FakeTradersPost, { more = [], ...how }: How, server: Server) {
        this.fake = fake
        this.#server = server
        const write = (...about: unknown[]): number => this.logged.push(about.map(String).join(' '))
        const log: Log = { warn: write, error: write }
        this.relay = new Relay({
            name: 'test',
            api: fake.address,
            // All processes of an app have one address.
            address: how.store ? 'https://server.test' : `http://127.0.0.1:${this.port}`,
            clientAddresses: [CLIENT, 'http://localhost/'],
            allowed: [
                { method: 'GET', path: /\/v1(\/[A-Za-z0-9%][A-Za-z0-9._~:=!%-]*)+/ },
                { method: 'POST', path: /\/v1\/streaming\/sessions/ },
                ...more,
            ],
            scopes: [
                Scope.ReadAccount,
                Scope.ReadTrading,
                Scope.WriteTradingPaper,
                Scope.StreamMarket,
                Scope.StreamTrading,
            ],
            secret: SECRET,
            log,
            ...how,
        })
        this.relay.handle('GET /hello', async (_, who) =>
            Response.json({ hello: (await who.client.account.get()).name }),
        )
        this.relay.handle('GET /notes/{id}', (_, __, { id }) => Response.json({ id }))
        this.relay.handle('POST /echo', async asked => new Response((await asked.text()).toUpperCase()))
    }

    static async start(fake: FakeTradersPost, how: How = {}): Promise<App> {
        const server = createServer()
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        const app = new App(fake, how, server)
        server.on('request', app.relay.onRequest).on('upgrade', app.relay.onUpgrade)
        app.relay.start()

        return app
    }

    get port(): number {
        return (this.#server.address() as AddressInfo).port
    }

    async stop(): Promise<void> {
        for (const phone of this.#phones) {
            phone.socket.terminate()
        }
        await this.relay.stop()
        this.#server.close()
        this.#server.closeAllConnections()
    }

    /** Not with `fetch()`, which would tidy up the path. */
    async call(method: string, path: string, token = '', body = ''): Promise<Answer> {
        const sent = request({
            port: this.port,
            host: '127.0.0.1',
            method,
            path,
            headers: {
                'Idempotency-Key': 'one',
                'Content-Type': path.startsWith('/oauth/') ? 'application/x-www-form-urlencoded' : 'application/json',
                'Content-Length': Buffer.byteLength(body),
                ...(token === '' ? {} : { Authorization: `Bearer ${token}` }),
            },
        })
        sent.end(body)
        const [answer] = await once(sent, 'response')

        return { status: answer.statusCode, headers: answer.headers, text: (await buffer(answer)).toString() }
    }

    // --- The sign-in ---------------------------------------------------------------------------------------------------

    async ask(address = CLIENT, scope = 'read:account'): Promise<Answer> {
        const asked = new URLSearchParams({
            redirect_uri: address,
            state: 'mine',
            scope,
            code_challenge: await codeChallenge(VERIFIER),
            code_challenge_method: 'S256',
        })

        return await this.call('GET', `/oauth/authorize?${asked}`)
    }

    /** TradersPost sends the person back. */
    async comeBack(answer: Record<string, string> = { code: 'tp-code' }, state?: string): Promise<Answer> {
        const sent = { state: state ?? told(await this.ask(), 'state'), iss: this.fake.address, ...answer }

        return await this.call('GET', `/oauth/back?${new URLSearchParams(sent)}`)
    }

    async take(code: string, verifier = VERIFIER): Promise<Answer> {
        const body = new URLSearchParams({ code, redirect_uri: CLIENT, code_verifier: verifier })

        return await this.call('POST', '/oauth/token', '', body.toString())
    }

    async signIn(): Promise<string> {
        return String(json(await this.take(told(await this.comeBack(), 'code'))).access_token)
    }

    async signOut(token: string): Promise<Answer> {
        return await this.call('POST', '/oauth/revoke', '', new URLSearchParams({ token }).toString())
    }

    // --- The live data -------------------------------------------------------------------------------------------------

    async ticket(token: string, endpoint: string): Promise<string> {
        const answer = await this.call('POST', '/v1/streaming/sessions', token, '{}')
        assert.equal(answer.status, 201, answer.text)

        return JSON.parse(answer.text).endpoints[endpoint].ticket
    }

    /** A device connects, as a browser does. */
    async dial(ticket: string, endpoint: string): Promise<Phone> {
        const address = `ws://127.0.0.1:${this.port}/stream/${endpoint}`
        const phone = new Phone(new WebSocket(address, ['traderspost.v1', `ticket.${ticket}`]))
        this.#phones.push(phone)
        const { promise, resolve, reject } = Promise.withResolvers<void>()
        phone.socket.on('open', resolve).on('unexpected-response', (sent, answer) => {
            sent.destroy()
            reject(new NotConnected(answer.statusCode ?? 0))
        })
        await promise
        assert.equal(phone.socket.protocol, 'traderspost.v1')

        return phone
    }

    async phone(token: string, endpoint: string): Promise<Phone> {
        const phone = await this.dial(await this.ticket(token, endpoint), endpoint)
        assert.equal((await phone.next()).type, 'hello')

        return phone
    }
}

/** A store in memory that can be looked into, that takes a moment as a database does, and that can fail. */
export class OpenStore implements Store {
    readonly values = new Map<string, Uint8Array>()
    broken = false
    readonly #inner = new MemoryStore()

    async #wait(): Promise<void> {
        await new Promise(resolve => setTimeout(resolve, 1))
        if (this.broken) {
            throw new Error('gone')
        }
    }

    async get(key: string): Promise<Uint8Array | null> {
        await this.#wait()

        return await this.#inner.get(key)
    }

    async put(key: string, value: Uint8Array, ends: Date): Promise<void> {
        await this.#wait()
        this.values.set(key, value)
        await this.#inner.put(key, value, ends)
    }

    async delete(key: string): Promise<boolean> {
        await this.#wait()

        return await this.#inner.delete(key)
    }

    async keys(prefix: string): Promise<string[]> {
        await this.#wait()

        return await this.#inner.keys(prefix)
    }

    async claim(key: string, holder: string, seconds: number): Promise<boolean> {
        await this.#wait()

        return await this.#inner.claim(key, holder, seconds)
    }
}
