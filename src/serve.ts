import { once } from 'node:events'
import { createServer } from 'node:http'
import type { Log } from './config.ts'
import type { Devices } from './devices.ts'
import type { Relay } from './relay.ts'
import { within } from './waiting.ts'

const LONGEST_STOP = 30_000
const HANG_UP_IDLE = 100
/** Longer than that of a proxy in front of it, which would otherwise send a call into a closed connection. */
const KEEP_ALIVE = 75_000

/** The web server, for `Relay.serve()`. */
export async function serve(
    relay: Relay,
    devices: Devices,
    log: Log,
    port: number,
    host: string,
    signal?: AbortSignal,
): Promise<void> {
    // A third is for the devices, a third for the connections to TradersPost, and the rest for calls and your own code.
    devices.most = Math.floor(mostFiles() / 3)
    const server = createServer(
        {
            keepAliveTimeout: KEEP_ALIVE,
            // Some clients ask for HTTP/2 this way, and are answered as always.
            shouldUpgradeCallback: request => request.headers.upgrade?.toLowerCase() === 'websocket',
        },
        relay.onRequest,
    )
    server.on('upgrade', relay.onUpgrade)
    server.listen(port, host)
    await once(server, 'listening')
    server.on('error', error => log.error('The web server failed', error))
    relay.start()

    await toldToStop(signal)
    const closed = once(server, 'close')
    server.close()
    // A connection of a client is closed as soon as its call is answered.
    const hangUp = setInterval(() => server.closeIdleConnections(), HANG_UP_IDLE)
    try {
        await within(LONGEST_STOP, Promise.all([relay.stop(), closed]))
    } catch (error) {
        log.error('The server stops, and something was still running.', error)
        server.closeAllConnections()
    } finally {
        clearInterval(hangUp)
    }
}

/** How many files and connections this process can have open. Node has already raised that as far as it may. */
export function mostFiles(): number {
    // It is not in the types yet.
    const report: typeof process.report & { excludeNetwork?: boolean } = process.report
    const before = report.excludeNetwork ?? false
    // It would look up the names of all connections.
    report.excludeNetwork = true
    const { userLimits } = report.getReport() as { userLimits?: { open_files?: { soft?: number | string } } }
    report.excludeNetwork = before
    const most = Number(userLimits?.open_files?.soft)

    return most > 0 ? most : Number.POSITIVE_INFINITY // Windows has no such limit
}

async function toldToStop(signal?: AbortSignal): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>()
    const told = (): void => resolve()
    const signals = ['SIGINT', 'SIGTERM'] as const
    for (const name of signals) {
        process.once(name, told)
    }
    signal?.addEventListener('abort', told)
    if (signal?.aborted) {
        resolve()
    }
    await promise
    signal?.removeEventListener('abort', told)
    for (const name of signals) {
        process.off(name, told)
    }
}
