import type { Scope, StreamEvent, SubscriptionRequest, TradersPostClient } from '@traderspost/sdk'
import type { Store } from './store.ts'
import type { Times } from './times.ts'

/** A call that the client may make. */
export interface Allow {
    method: string
    /** It has to match the whole path, such as `/\/v1\/connection-accounts\/[^/]+\/orders/`. */
    path: RegExp
}

/** What `who.subscribe()` takes: what the stream of the SDK takes, such as `{ channels: ['orders'] }` or `appEvents(['signals'])`. */
export type Subscription = SubscriptionRequest | Extract<Parameters<Stream['subscribe']>[0], { endpoint: unknown }>

type Stream = ReturnType<TradersPostClient['stream']>

/** What your own code hears: `message.type` says what it is, such as `order`, `position`, `snapshot` or `quote`. */
export type Message = StreamEvent

/** A TradersPost account that is signed in, with the permissions it gave, on one or more devices. */
export interface Person {
    readonly accountId: string
    readonly name: string
    /** The SDK for this person, for your own calls. */
    readonly client: TradersPostClient
    /** Gets your own code live data, which `happened` is told. Call it in `start`, or later while your own code runs. */
    subscribe(subscription: Subscription): void
}

/** A call of the client that changes something. */
export interface Change {
    readonly who: Person
    readonly method: string
    readonly path: string
    /** What is sent: `before` may change it. */
    body: string
    /** What TradersPost answered, for `after`. */
    status: number
    answer: string
}

/** Where warnings and errors go. */
export interface Log {
    warn(...about: unknown[]): void
    error(...about: unknown[]): void
}

/** What an app decides. */
export interface Config {
    /** What people see when they allow the app. */
    name: string
    /** The address of TradersPost. */
    api: string
    /** The public address of this server. */
    address: string
    /** Where a sign-in may go back to. */
    clientAddresses: readonly string[]
    /** The calls the client may make. Anything else is refused. */
    allowed: readonly Allow[]
    /** What the client may ask for. */
    scopes: readonly Scope[]

    /**
     * Keeps the sign-ins, so that they are still there after this server slept or started again, and shares them between
     * processes. Without one they are in memory, which is for your own computer.
     */
    store?: Store | undefined
    /**
     * Encrypts what goes into the store: 32 characters or more, and the same in every process. With another one people sign
     * in again.
     */
    secret?: string | undefined

    /**
     * Keeps your own code running for everybody who is signed in, with no client connected. It needs a host that does not
     * sleep. Without it your own code runs while a client of the person is connected, and then this server holds nothing
     * open and can sleep.
     */
    alwaysOn?: boolean | undefined
    /**
     * Called when your own code begins for a person, before anything is heard: each time a client connects after there was
     * none, and with `alwaysOn` at the sign-in and when a process starts. Call `who.subscribe()` in it. With more than one
     * process it runs in one of them.
     */
    start?: ((who: Person, signal: AbortSignal) => Promise<void> | void) | undefined
    /**
     * Called with what `who.subscribe()` asked for, one message after the other. For one person it is never called twice at a
     * time. `signal` is aborted when your own code must stop for the person, as another process may go on with it: finish what
     * you do, and begin nothing new.
     */
    happened?: ((who: Person, message: Message, signal: AbortSignal) => Promise<void> | void) | undefined
    /** Called before the client changes something. It can change the body, or refuse the call: `throw new Refused(...)`. */
    before?: ((change: Change) => Promise<void> | void) | undefined
    /** Called when TradersPost answered. */
    after?: ((change: Change) => Promise<void> | void) | undefined

    /** Where warnings and errors go. The console, when you leave it out. */
    log?: Log | undefined

    /** @internal Shorter in the tests. */
    times?: Partial<Times>
}
