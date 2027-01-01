import { request as requestHttp } from 'node:http'
import { request as requestHttps } from 'node:https'
import { buffer } from 'node:stream/consumers'
import { createClient, OAuth, type OAuthMetadata, type TradersPostClient, withMetadata } from '@traderspost/sdk'
import { Refused } from './refused.ts'
import { CALL } from './times.ts'
import type { Registered } from './tokens.ts'

export interface Answer {
    status: number
    headers: Record<string, string | string[] | undefined>
    body: Buffer
}

/** The way to TradersPost. Nothing here is sent twice. */
export class Api {
    readonly address: string
    readonly #to: URL

    constructor(address: string) {
        this.address = address.replace(/\/+$/, '')
        this.#to = new URL(this.address)
    }

    client(tokenProvider: () => Promise<string>): TradersPostClient {
        return createClient({ tokenProvider, baseUrl: this.address, timeout: CALL })
    }

    oauth(app?: Registered): OAuth {
        return app === undefined
            ? new OAuth({ baseUrl: this.address, timeout: CALL })
            : this.oauthOf(app.clientId, app.about)
    }

    oauthOf(clientId: string, about: OAuthMetadata): OAuth {
        return new OAuth(withMetadata({ clientId, baseUrl: this.address, timeout: CALL }, about))
    }

    /**
     * Sends a call, once. It is never repeated: an order without an answer may have reached the broker. This is not `fetch()`,
     * which would tidy up the path, and which sends a call again after some answers.
     */
    async send(method: string, target: string, headers: Record<string, string>, body: Buffer): Promise<Answer> {
        const { protocol, hostname, port, pathname } = this.#to
        const request = protocol === 'https:' ? requestHttps : requestHttp
        const { promise, resolve, reject } = Promise.withResolvers<Answer>()
        try {
            request(
                {
                    protocol,
                    // An IPv6 address has brackets in a URL.
                    hostname: hostname.replace(/^\[|\]$/g, ''),
                    port,
                    path: pathname.replace(/\/$/, '') + target,
                    method,
                    headers: {
                        ...headers,
                        'User-Agent': 'traderspost-typescript-relay',
                        ...(method === 'GET' && body.length === 0 ? {} : { 'Content-Length': body.length }),
                    },
                    signal: AbortSignal.timeout(CALL),
                },
                async answer => {
                    try {
                        resolve({
                            status: answer.statusCode ?? 502,
                            headers: answer.headers,
                            body: await buffer(answer),
                        })
                    } catch (error) {
                        reject(error)
                    }
                },
            )
                .on('error', reject)
                .end(body)
        } catch {
            throw new Refused(400, 'invalid_request', 'This is not a call that can be passed on.')
        }
        try {
            return await promise
        } catch {
            // The cause is not kept with it: it can hold the call, and so the token.
            throw new Refused(
                504,
                'no_answer',
                'TradersPost did not answer. The call may have arrived: look before you repeat it.',
            )
        }
    }
}
