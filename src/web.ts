/** Reads requests and writes answers. */

import { type IncomingMessage, type ServerResponse, STATUS_CODES } from 'node:http'
import type { Duplex } from 'node:stream'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { ApiError, TradersPostError } from '@traderspost/sdk'
import type { Log, Person } from './config.ts'
import { Refused, tradersPostFailed } from './refused.ts'
import { CALL } from './times.ts'
import { whyOf } from './vault.ts'

const LARGEST = 1 << 20

/** Any page may ask, as only the client has a token. There are no cookies. */
const OPEN = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': '*' }

/** What was asked for, as it came: it is not decoded, and no dots are resolved. */
export function targetOf(request: IncomingMessage): { path: string; query: string } {
    const target = request.url ?? ''
    const mark = target.indexOf('?')

    return mark < 0 ? { path: target, query: '' } : { path: target.slice(0, mark), query: target.slice(mark + 1) }
}

/** What the client sent, when it is not too large. */
export async function bodyOf(request: IncomingMessage): Promise<Buffer> {
    const { promise, resolve, reject } = Promise.withResolvers<Buffer>()
    const parts: Buffer[] = []
    let size = 0
    const tooLarge = (): void => reject(new Refused(413, 'too_large', 'The call is too large.'))
    const notWhole = (): void => reject(new Refused(400, 'invalid_request', 'The call did not arrive whole.'))
    const take = (part: Buffer): void => {
        size += part.length
        if (size > LARGEST) {
            tooLarge()
        } else {
            parts.push(part)
        }
    }
    const whole = (): void => resolve(Buffer.concat(parts))
    if (Number(request.headers['content-length']) > LARGEST) {
        tooLarge()
    }
    const late = setTimeout(notWhole, CALL)
    request.on('data', take).on('end', whole).on('error', notWhole).on('close', notWhole)
    try {
        return await promise
    } finally {
        clearTimeout(late)
        request.off('data', take).off('end', whole).off('close', notWhole)
        // What is left of it is thrown away.
        request.resume()
    }
}

/** Answers the question of a browser whether a page may ask. */
export function preflight(request: IncomingMessage): Response | undefined {
    if (request.method !== 'OPTIONS' || request.headers['access-control-request-method'] === undefined) {
        return undefined
    }

    return new Response(null, {
        status: 204,
        headers: {
            'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE',
            'Access-Control-Allow-Headers': String(request.headers['access-control-request-headers'] ?? ''),
            'Access-Control-Max-Age': '600',
        },
    })
}

export async function write(answer: Response, response: ServerResponse): Promise<void> {
    response.writeHead(
        answer.status,
        [...[...answer.headers].filter(([name]) => !(name in OPEN)), ...Object.entries(OPEN)].flat(),
    )
    if (answer.body === null) {
        response.end()

        return
    }
    try {
        await pipeline(Readable.fromWeb(answer.body), response)
    } catch {
        // The client is gone, or an answer of your own broke off: the connection is closed.
    }
}

/** Refuses a device that wants to connect. There is no response object for it, only the connection. */
export async function refuse(answer: Response, socket: Duplex): Promise<void> {
    const body = await answer.text()
    const headers = { ...Object.fromEntries(answer.headers), ...OPEN, 'Content-Length': Buffer.byteLength(body) }
    const lines = Object.entries({ ...headers, Connection: 'close' }).map(([name, value]) => `${name}: ${value}\r\n`)
    socket.once('finish', () => socket.destroy())
    socket.end(`HTTP/1.1 ${answer.status} ${STATUS_CODES[answer.status] ?? ''}\r\n${lines.join('')}\r\n${body}`)
}

/** What the client is told when something did not work. */
export function refusalOf(error: unknown, log: Log): Response {
    if (error instanceof TradersPostError && error.cause instanceof Refused) {
        return refusalOf(error.cause, log) // there was no token for a call of your own
    }
    if (error instanceof Refused) {
        if (error.cause !== undefined) {
            log.warn(`${error.message} ${whyOf(error)}`)
        }

        return error.answer()
    }
    if (error instanceof TradersPostError) {
        // TradersPost refused a call of your own, or did not answer.
        const status = error instanceof ApiError ? (error.status ?? 0) : 0

        return tradersPostFailed(status >= 400 && status < 600 ? status : 502).answer()
    }
    log.error('A request failed', error)

    return new Refused(500, 'failed', 'This did not work.').answer()
}

export type OwnAnswer = (request: Request, who: Person, params: Record<string, string>) => Promise<Response> | Response

/** The request for a call of your own, as `fetch()` has it. */
export async function requestOf(request: IncomingMessage, address: string): Promise<Request> {
    const method = request.method ?? 'GET'
    const headers = new Headers()
    for (const [name, value] of Object.entries(request.headers)) {
        headers.set(name, String(value))
    }
    const body = await bodyOf(request)

    return new Request(new URL(request.url ?? '', address), {
        method,
        headers,
        body: method === 'GET' || method === 'HEAD' ? null : new Uint8Array(body),
    })
}
