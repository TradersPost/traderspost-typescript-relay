/** An answer that says no. Throw it in code of your own: the client gets it as an error of TradersPost. */
export class Refused extends Error {
    override readonly name: string = 'Refused'
    readonly status: number
    readonly code: string

    constructor(status: number, code: string, detail: string, options?: ErrorOptions) {
        super(detail, options)
        this.status = status
        this.code = code
    }

    /** @internal */
    answer(): Response {
        const body = {
            type: 'about:blank',
            title: this.message,
            status: this.status,
            code: this.code,
            detail: this.message,
        }

        return Response.json(body, {
            status: this.status,
            headers: { 'Content-Type': 'application/problem+json' },
        })
    }
}

/** Not a 401, as the client would sign out. */
export const notReady = (cause?: unknown): Refused =>
    new Refused(503, 'not_ready', 'Nothing was sent. Try again in a moment.', { cause })

export const signInEnded = (): Refused => new Refused(401, 'unauthorized', 'The sign-in has ended. Sign in again.')

export const notFound = (): Refused => new Refused(404, 'not_found', 'There is nothing here.')

export const tradersPostFailed = (status = 502): Refused =>
    new Refused(status, 'traderspost_failed', 'TradersPost did not do this.')
