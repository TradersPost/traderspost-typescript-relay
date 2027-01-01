import type { OAuthMetadata, TokenSet } from '@traderspost/sdk'
import { RENEW_BEFORE } from './times.ts'

/**
 * This server, as an app that TradersPost knows. Tokens are only renewed by the app they were given to, so each sign-in keeps
 * it.
 */
export interface Registered {
    clientId: string
    about: OAuthMetadata
}

/** The tokens of TradersPost. They leave this server only to TradersPost, and into the store only encrypted. */
export interface Tokens {
    access: string
    refresh: string
    scopes: string[]
    ends: number | null
}

export const tokensOf = (given: TokenSet): Tokens => ({
    access: given.accessToken,
    refresh: given.refreshToken,
    scopes: [...given.scopes],
    ends: given.expiresAt?.getTime() ?? null,
})

export const expired = (tokens: Tokens, at: number): boolean => tokens.ends !== null && tokens.ends - at <= RENEW_BEFORE
