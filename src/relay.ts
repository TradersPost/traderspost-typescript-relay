import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { Api } from './api.ts'
import { Calls } from './calls.ts'
import type { Config, Log } from './config.ts'
import { Devices } from './devices.ts'
import { People } from './people.ts'
import { notFound } from './refused.ts'
import { serve } from './serve.ts'
import { SignIn } from './sign-in.ts'
import { USUAL } from './times.ts'
import { Vault } from './vault.ts'
import { type OwnAnswer, preflight, refusalOf, refuse, requestOf, targetOf, write } from './web.ts'

/**
 * What stands between the client of an app and TradersPost. It connects to nothing before it is needed.
 *
 * `serve()` runs it. To put it into a server of your own, give that `onRequest` and `onUpgrade`, and call `start()` before and
 * `stop()` after.
 *
 * All of it shares one thread: code of yours that computes for long holds up everybody.
 */
export class Relay {
    readonly #address: string
    readonly #log: Log
    readonly #people: People
    /** @internal */
    readonly devices: Devices
    readonly #calls: Calls
    readonly #routes: Record<string, (request: IncomingMessage) => Promise<Response> | Response>
    readonly #own: { method: string; path: RegExp; answer: OwnAnswer }[] = []

    constructor(config: Config) {
        const times = { ...USUAL, ...config.times }
        const log = config.log ?? console
        const api = new Api(config.api)
        const vault = new Vault(config.store, config.secret ?? '', times, log)
        this.#address = config.address
        this.#log = log
        this.#people = new People(config, api, vault, times, log)
        this.devices = new Devices(this.#people, config.address)
        this.#calls = new Calls(config, api, this.#people, this.devices, log)
        const signIn = new SignIn(config, api, vault, this.#people, times)
        this.#routes = {
            'GET /.well-known/oauth-authorization-server': () => signIn.about(),
            'POST /oauth/register': () => signIn.register(),
            'GET /oauth/authorize': request => signIn.authorize(request),
            'GET /oauth/back': request => signIn.comeBack(request),
            'POST /oauth/token': request => signIn.token(request),
            'POST /oauth/revoke': request => signIn.revoke(request),
        }
    }

    /**
     * Adds a call of your own for people who are signed in, such as `GET /hello`. In `GET /notes/{id}` the id is `params.id`.
     */
    handle(call: string, answer: OwnAnswer): void {
        const [method = '', path = ''] = call.split(' ')
        const pattern = path
            .split(/(\{\w+\})/)
            .map(part => (/^\{\w+\}$/.test(part) ? `(?<${part.slice(1, -1)}>[^/]+)` : part.replace(/[^\w/-]/g, '\\$&')))
            .join('')
        this.#own.push({ method, path: new RegExp(`^${pattern}$`), answer })
    }

    /**
     * Listens until the process is told to stop, or `signal` is aborted. Then it ends the connections, and returns when your own
     * code has stopped for everybody, so another process can go on with it at once.
     */
    async serve(port: number, host: string, signal?: AbortSignal): Promise<void> {
        await serve(this, this.devices, this.#log, port, host, signal)
    }

    /** With `alwaysOn` your own code begins for everybody who is signed in. */
    start(): void {
        this.#people.start()
    }

    /** Ends the live connections and your own code. The calls that are under way are still answered. */
    async stop(): Promise<void> {
        await this.#people.stop()
    }

    /** Answers a request, for a server of your own. */
    readonly onRequest = (request: IncomingMessage, response: ServerResponse): void => {
        this.#answer(request)
            .then(answer => write(answer, response))
            .catch(error => {
                this.#log.error('An answer could not be written', error)
                response.destroy()
            })
    }

    /** Answers a device that wants to connect, for a server of your own: give it to the event `upgrade`. */
    readonly onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
        // One that is gone is not waited for.
        socket.on('error', () => socket.destroy())
        this.devices
            .connect(request, socket, head)
            .catch(async error => await refuse(refusalOf(error, this.#log), socket))
    }

    async #answer(request: IncomingMessage): Promise<Response> {
        try {
            return preflight(request) ?? (await this.#route(request))
        } catch (error) {
            return refusalOf(error, this.#log)
        }
    }

    async #route(request: IncomingMessage): Promise<Response> {
        const { path } = targetOf(request)
        if (path.startsWith('/v1/')) {
            return await this.#calls.passOn(request)
        }
        const route = `${request.method} ${path}`
        const known = Object.hasOwn(this.#routes, route) ? this.#routes[route] : undefined
        if (known !== undefined) {
            return await known(request)
        }
        for (const one of this.#own) {
            const found = one.method === request.method ? one.path.exec(path) : null
            if (found !== null) {
                return await this.#ownAnswer(request, one.answer, found.groups ?? {})
            }
        }

        throw notFound()
    }

    async #ownAnswer(request: IncomingMessage, answer: OwnAnswer, found: Record<string, string>): Promise<Response> {
        const params: Record<string, string> = {}
        for (const [name, value] of Object.entries(found)) {
            try {
                params[name] = decodeURIComponent(value)
            } catch {
                throw notFound()
            }
        }
        const who = await this.#people.sessions.of(request)
        // Renewed here if needed, so that a sign-in that has ended is a 401 and not a failed call.
        await who.accessToken()
        const { person } = await this.#people.joined(who)

        return await answer(await requestOf(request, this.#address), person, params)
    }
}
