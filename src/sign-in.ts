/**
 * The sign-in, as the client sees it.
 *
 * To the client this server looks like TradersPost. But the tokens of TradersPost stay here. The client gets a token of this
 * server, which opens nothing else. It is sent in a header and never in a cookie, so no other page can use it and there is
 * nothing to forge.
 */

import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { codeChallenge, OAuthError, parseCallback, Scope, TradersPostError } from '@traderspost/sdk'
import type { Api } from './api.ts'
import type { Config } from './config.ts'
import type { People } from './people.ts'
import { Refused } from './refused.ts'
import type { Kept } from './sessions.ts'
import { REGISTERED, RENEWAL, SESSION, SIGN_IN, type Times } from './times.ts'
import { type Registered, type Tokens, tokensOf } from './tokens.ts'
import { hashed, makeSecret, type Vault } from './vault.ts'
import { Together } from './waiting.ts'
import { bodyOf, targetOf } from './web.ts'

/** What the client asked with, while the person is at TradersPost. */
interface Asked {
    address: string
    state: string
    challenge: string
    app: Registered
    verifier: string
}

/** What a code of this server stands for. */
interface Code {
    address: string
    challenge: string
    app: Registered
    tokens: Tokens
}

/** On this computer the port can change, so it does not count there. */
const withoutPort = (address: string): string =>
    address.replace(/^(http:\/\/(?:localhost|127\.0\.0\.1))(?::[0-9]+)?\/?$/, '$1/')

const redirect = (to: string): Response => new Response(null, { status: 302, headers: { Location: to } })

const sameText = (one: string, other: string): boolean =>
    timingSafeEqual(Buffer.from(hashed(one)), Buffer.from(hashed(other)))

const formOf = async (request: IncomingMessage): Promise<URLSearchParams> =>
    new URLSearchParams((await bodyOf(request)).toString())

export class SignIn {
    readonly #config: Config
    readonly #api: Api
    readonly #vault: Vault
    readonly #people: People
    readonly #times: Times
    readonly #address: string
    readonly #back: string
    /** Where the store has this server as an app. It is another app when its address changes. */
    readonly #registeredAt: string
    readonly #registered = new Together(() => this.#register())

    constructor(config: Config, api: Api, vault: Vault, people: People, times: Times) {
        this.#config = config
        this.#api = api
        this.#vault = vault
        this.#people = people
        this.#times = times
        this.#address = config.address.replace(/\/+$/, '')
        this.#back = `${this.#address}/oauth/back`
        this.#registeredAt = `app/${hashed(`${api.address} ${this.#address} ${config.name}`)}`
    }

    about(): Response {
        const at = `${this.#address}/oauth`

        return Response.json({
            issuer: this.#address,
            authorization_endpoint: `${at}/authorize`,
            token_endpoint: `${at}/token`,
            registration_endpoint: `${at}/register`,
            revocation_endpoint: `${at}/revoke`,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code'],
            code_challenge_methods_supported: ['S256'],
            token_endpoint_auth_methods_supported: ['none'],
            authorization_response_iss_parameter_supported: true,
        })
    }

    /** There is one client, this app's own. */
    register(): Response {
        return Response.json({ client_id: 'client', token_endpoint_auth_method: 'none' }, { status: 201 })
    }

    /** Sends the person on to TradersPost. The client proves with its challenge that it is the one that asked. */
    async authorize(request: IncomingMessage): Promise<Response> {
        const asked = new URLSearchParams(targetOf(request).query)
        const address = asked.get('redirect_uri') ?? ''
        const challenge = asked.get('code_challenge') ?? ''
        if (!this.#config.clientAddresses.map(withoutPort).includes(withoutPort(address))) {
            throw new Refused(400, 'invalid_request', 'This address is not one of the client of this app.')
        }
        if (asked.get('code_challenge_method') !== 'S256' || challenge === '') {
            throw new Refused(400, 'invalid_request', 'A sign-in needs a code challenge.')
        }

        const app = await this.#registered.run()
        const wanted = (asked.get('scope') ?? '').split(' ')
        const scopes = this.#config.scopes.filter(scope => wanted.includes(scope))
        const ours = await this.#api.oauth(app).newAuthorizationRequest({
            redirectUri: this.#back,
            scopes: scopes.length > 0 ? scopes : [Scope.ReadAccount],
        })
        // In the store, as this server can fall asleep or the person can come back to another process.
        const kept: Asked = {
            address,
            state: asked.get('state') ?? '',
            challenge,
            app,
            verifier: ours.codeVerifier,
        }
        await this.#vault.save(`signin/${hashed(ours.state)}`, kept, this.#times.now() + SIGN_IN)

        return redirect(ours.url)
    }

    /** TradersPost sends the person here. The tokens stay, and the client gets a code of this server. */
    async comeBack(request: IncomingMessage): Promise<Response> {
        const { query } = targetOf(request)
        const state = new URLSearchParams(query).get('state') ?? ''
        const asked = await this.#vault.take<Asked>(`signin/${hashed(state)}`)
        if (asked === null) {
            throw new Refused(400, 'invalid_request', 'This sign-in is over. Start it again.')
        }

        const answer = new URLSearchParams({ state: asked.state, iss: this.#address })
        const tokens = await this.#exchange(`${this.#back}?${query}`, state, asked)
        if (typeof tokens === 'string') {
            answer.set('error', tokens)
        } else {
            const code = makeSecret()
            const kept: Code = { address: asked.address, challenge: asked.challenge, app: asked.app, tokens }
            await this.#vault.save(`code/${hashed(code)}`, kept, this.#times.now() + SIGN_IN)
            await this.#vault.save(this.#registeredAt, asked.app, this.#times.now() + REGISTERED)
            answer.set('code', code)
        }

        return redirect(`${asked.address}${asked.address.includes('?') ? '&' : '?'}${answer}`)
    }

    /** The tokens, or the error for the client. */
    async #exchange(url: string, state: string, asked: Asked): Promise<Tokens | string> {
        try {
            const code = parseCallback(url, state, asked.app.about.issuer)

            return tokensOf(
                await this.#api
                    .oauth(asked.app)
                    .exchange({ code, redirectUri: this.#back, codeVerifier: asked.verifier }),
            )
        } catch (error) {
            if (!(error instanceof TradersPostError)) {
                throw error
            }

            return error instanceof OAuthError && error.code === 'access_denied' ? 'access_denied' : 'server_error'
        }
    }

    /** Takes the code, once, for a token of this server. */
    async token(request: IncomingMessage): Promise<Response> {
        const sent = await formOf(request)
        const code = await this.#vault.take<Code>(`code/${hashed(sent.get('code') ?? '')}`)
        if (
            code === null ||
            sent.get('redirect_uri') !== code.address ||
            !sameText(code.challenge, await codeChallenge(sent.get('code_verifier') ?? ''))
        ) {
            return Response.json({ error: 'invalid_grant' }, { status: 400 })
        }

        const token = makeSecret()
        const { app, tokens } = code
        const kept: Kept = { app, tokens, scopes: tokens.scopes, ends: this.#times.now() + SESSION }
        await this.#vault.save(`session/${hashed(token)}`, kept, kept.ends)
        const who = this.#people.sessions.remember(hashed(token), kept)
        if (this.#config.alwaysOn) {
            // Your own code starts at the sign-in, and not only when the client first asks for something.
            this.#people.joinSoon(who)
        }

        return Response.json(
            {
                access_token: token,
                token_type: 'Bearer',
                expires_in: SESSION / 1000,
                scope: kept.scopes.join(' '),
            },
            { headers: { 'Cache-Control': 'no-store' } },
        )
    }

    /** Signs out: here, and at TradersPost. */
    async revoke(request: IncomingMessage): Promise<Response> {
        const who = await this.#people.sessions.find(hashed((await formOf(request)).get('token') ?? ''))
        if (who !== undefined) {
            // A renewal that is going on ends first, and the tokens are read again, as another process may have renewed them.
            await this.#vault.alone(`renew/${who.key}`, RENEWAL, async () => {
                const kept = await this.#vault.load<Kept>(who.at)
                await this.#people.sessions.forget(who)
                if (kept !== null) {
                    await this.#api.oauth(who.app).revoke(kept.tokens.refresh || kept.tokens.access)
                }
            })
        }

        return new Response()
    }

    /** Makes this server known to TradersPost, at the first sign-in. */
    async #register(): Promise<Registered> {
        const known = await this.#vault.load<Registered>(this.#registeredAt)
        if (known !== null) {
            return known
        }
        const about = await this.#api.oauth().discover()
        const made = await this.#api
            .oauthOf('', about)
            .register({ name: this.#config.name, redirectUris: [this.#back] })
        const app: Registered = { clientId: made.clientId, about }
        await this.#vault.save(this.#registeredAt, app, this.#times.now() + REGISTERED)

        return app
    }
}
