import type { TestContext } from 'node:test'
import type { Frame } from '../src/frame.ts'
import { App, type How } from './app.ts'
import { FakeTradersPost } from './fake.ts'

/** A pretend TradersPost, and the processes of an app. */
export class World {
    readonly fake = new FakeTradersPost()
    /** What your own code heard. */
    readonly heard: string[] = []
    readonly #apps: App[] = []

    static async of(test: TestContext): Promise<World> {
        const world = new World()
        await world.fake.start()
        test.after(async () => {
            await Promise.all(world.#apps.map(app => app.stop()))
            world.fake.stop()
        })

        return world
    }

    async app(how: How = {}): Promise<App> {
        const app = await App.start(this.fake, how)
        this.#apps.push(app)

        return app
    }

    /** An app with code of its own, which hears orders and prices. */
    async withOwnCode(how: How = {}): Promise<App> {
        return await this.app({
            alwaysOn: true,
            start: who => {
                who.subscribe({ channels: ['orders', 'positions'] })
                who.subscribe({ channels: ['quotes'], symbols: ['AAPL'] })
            },
            happened: (_, message) => {
                this.heard.push(message.type)
            },
            ...how,
        })
    }
}

/** A message that TradersPost sends about an order. */
export function order(subscriptions: string[], more: Frame = {}): Frame {
    return {
        type: 'order',
        ts: '2026-01-01T00:00:00Z',
        subscriptions,
        context: { connection_account_id: 'a', mode: 'paper' },
        channel: 'orders',
        event: 'filled',
        seq: 70,
        data: { order: { id: 'o1', created_at: '2026-01-01T00:00:00Z' } },
        ...more,
    }
}
