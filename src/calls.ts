import type { IncomingMessage } from 'node:http'
import type { Answer, Api } from './api.ts'
import type { Allow, Change, Config, Log } from './config.ts'
import type { Devices } from './devices.ts'
import type { People } from './people.ts'
import { Refused } from './refused.ts'
import { bodyOf, targetOf } from './web.ts'

/**
 * A . or .. as a part of a path, also between encoded slashes, and %2e, which stands for a dot. They lead to another path,
 * whatever the patterns of the app say.
 */
const ELSEWHERE = /%2e|(?:^|[/\\]|%2f|%5c)\.\.?(?:$|[/\\]|%2f|%5c)/i
const SENT_ON = ['Accept', 'Content-Type', 'Idempotency-Key']
const SENT_BACK = ['Content-Type', 'Retry-After', 'X-Request-Id']
/** These have no body. */
const EMPTY = [204, 205, 304]

/** The headers with these names. */
function only(names: string[], headers: Answer['headers']): Record<string, string> {
    const found = names.map(name => [name, headers[name.toLowerCase()]] as const)

    return Object.fromEntries(
        found.filter(([, value]) => value !== undefined).map(([name, value]) => [name, `${value}`]),
    )
}

/** Whether a call opens live data, however its path is written. */
function opens(method: string, path: string): boolean {
    try {
        return method === 'POST' && decodeURIComponent(path) === '/v1/streaming/sessions'
    } catch {
        return false
    }
}

/** Whether the client may make a call. The path is as it came, without what follows the question mark: it is not decoded. */
export function isAllowed(allowed: readonly Allow[], method: string, path: string): boolean {
    // The whole path, in one line, and with nothing remembered from the call before.
    const whole = ({ source, flags }: RegExp): RegExp => new RegExp(`^(?:${source})$`, flags.replace(/[gmy]/g, ''))

    return !ELSEWHERE.test(path) && allowed.some(one => one.method === method && whole(one.path).test(path))
}

/** Passes the allowed calls on to TradersPost. */
export class Calls {
    readonly #config: Config
    readonly #api: Api
    readonly #people: People
    readonly #devices: Devices
    readonly #log: Log

    constructor(config: Config, api: Api, people: People, devices: Devices, log: Log) {
        this.#config = config
        this.#api = api
        this.#people = people
        this.#devices = devices
        this.#log = log
    }

    async passOn(request: IncomingMessage): Promise<Response> {
        const who = await this.#people.sessions.of(request)
        const { method = '', url = '' } = request
        const { path } = targetOf(request)
        if (!isAllowed(this.#config.allowed, method, path)) {
            throw new Refused(403, 'not_allowed_here', 'The server of this app does not pass on this call.')
        }
        let body = await bodyOf(request)

        // Opening live data changes nothing, and is not for your own code.
        const opening = opens(method, path)
        const { before, after } = this.#config
        let change: Change | undefined
        if (method !== 'GET' && !opening && (before ?? after) !== undefined) {
            const member = await this.#people.joined(who)
            const text = body.toString()
            change = { who: member.person, method, path, body: text, status: 0, answer: '' }
            await before?.(change)
            if (change.body !== text) {
                body = Buffer.from(change.body)
            }
        }

        const headers = { ...only(SENT_ON, request.headers), Authorization: `Bearer ${await who.accessToken()}` }
        const answer = await this.#api.send(method, url, headers, body)
        if (opening && answer.status >= 200 && answer.status < 300) {
            return await this.#devices.session(who, answer.body)
        }

        if (change !== undefined && after !== undefined) {
            change.status = answer.status
            change.answer = answer.body.toString()
            try {
                await after(change)
            } catch (error) {
                // The call was made: the client must hear what came of it.
                this.#log.error('Your own code failed', error)
            }
        }

        return new Response(EMPTY.includes(answer.status) ? null : new Uint8Array(answer.body), {
            status: answer.status,
            headers: only(SENT_BACK, answer.headers),
        })
    }
}
