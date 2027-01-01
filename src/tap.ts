import type { ClientRequest, IncomingMessage } from 'node:http'
import type { WebSocketConstructor } from '@traderspost/sdk'
import { type ClientOptions, type RawData, WebSocket } from 'ws'

/** What listens in on a connection to TradersPost. */
export interface Listener {
    /** Gets what TradersPost sent, and says what the SDK gets of it. */
    heard(text: string): string
    /** What is sent to TradersPost in place of a command of the SDK, or undefined for nothing. */
    command(text: string): string | undefined
    /** TradersPost did not take the ticket. */
    refused(status: number): void
}

/**
 * Sits between the SDK and the connection to TradersPost. The SDK keeps the connection: sessions, tickets, pings, renewals, and
 * how fast commands may come. Here the devices get the messages as they came, and their subscriptions go out as they asked for
 * them.
 */
export function tapped(listener: Listener): WebSocketConstructor {
    return class extends WebSocket {
        constructor(url: string, protocols?: string | string[], options?: ClientOptions) {
            super(url, protocols, { ...options, perMessageDeflate: false })
            // Before the SDK hears of it, so that it asks for a token of another sign-in when it tries again.
            this.on('unexpected-response', (_: ClientRequest, response: IncomingMessage) =>
                listener.refused(response.statusCode ?? 0),
            )
        }

        override emit(event: string | symbol, ...about: unknown[]): boolean {
            if (event === 'message' && about[1] !== true) {
                return super.emit(event, listener.heard(String(about[0] as RawData)), false)
            }

            return super.emit(event, ...about)
        }

        override send(data: string): void {
            const command = listener.command(data)
            if (command !== undefined) {
                super.send(command)
            }
        }
    }
}
