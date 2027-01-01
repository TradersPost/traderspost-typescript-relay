/** How long things last, in milliseconds. */

const SECOND = 1000
const MINUTE = 60 * SECOND
const DAY = 24 * 60 * MINUTE

export const SIGN_IN = 10 * MINUTE
export const SESSION = 30 * DAY
/** TradersPost deletes an app that nobody signed in to for 30 days. */
export const REGISTERED = 29 * DAY
/** A token that ends this soon is renewed first. */
export const RENEW_BEFORE = MINUTE
/** A call to TradersPost, and one of the client until it has arrived. */
export const CALL = 30 * SECOND
/** A question to the store. */
export const STORE = 10 * SECOND
/** A renewal is one call, a look in the store and a few tries to save, and no other process renews meanwhile. */
export const RENEWAL = CALL + 4 * STORE

/** Those that are shorter in the tests, which can also change the clock. */
export interface Times {
    /** How long a connection to TradersPost stays when the last device left. A page that is loaded again then costs nothing. */
    linger: number
    /** A process that dies without a word keeps its people this long. Then another process goes on. */
    claimLasts: number
    claimEvery: number
    /** How long a process goes on with a sign-in that ended in another one. */
    checkEvery: number
    /** A device that takes nothing for so long is cut off. */
    slowestWrite: number
    /** How long a device has to take the end of its connection. */
    hangUp: number
    /** The clock. */
    now: () => number
}

export const USUAL: Times = {
    linger: 30 * SECOND,
    claimLasts: MINUTE,
    claimEvery: 15 * SECOND,
    checkEvery: MINUTE,
    slowestWrite: 10 * SECOND,
    hangUp: 5 * SECOND,
    now: Date.now,
}

/** A time as TradersPost writes it. */
export const written = (at: number): string => new Date(at).toISOString()
