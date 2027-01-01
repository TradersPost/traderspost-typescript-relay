import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { json, NotConnected } from './app.ts'
import { until } from './until.ts'
import { order, World } from './world.ts'

const refusedWith = (status: number) => (error: unknown) => error instanceof NotConnected && error.status === status

test('devices share one connection, and each gets only its own', async t => {
    const world = await World.of(t)
    const app = await world.app()
    const token = await app.signIn()
    const [one, two] = [await app.phone(token, 'market'), await app.phone(token, 'market')]
    const theirs = await world.fake.socket('market', 1)
    const mine = await one.subscribe(['quotes'], { symbols: ['AAPL'], unheard: { of: 1 } })
    const asked = await theirs.next('subscribe')
    assert.deepEqual([asked.symbols, asked.unheard], [['AAPL'], { of: 1 }])
    const other = await two.subscribe(['quotes', 'bars'], { symbols: ['MSFT'] })
    const [first, second] = [asked.given, await theirs.subscribed()]

    theirs.say({ type: 'quote', subscriptions: [second], symbol: 'MSFT' })
    theirs.say({ type: 'quote', subscriptions: [first, second], symbol: 'AAPL' })
    assert.deepEqual(await one.next(), { type: 'quote', subscriptions: [mine], symbol: 'AAPL' })
    assert.deepEqual(await two.next(), { type: 'quote', subscriptions: [other], symbol: 'MSFT' })
    assert.deepEqual(await two.next(), { type: 'quote', subscriptions: [other], symbol: 'AAPL' })
    assert.equal(world.fake.connections('market'), 1)

    // What nobody asks for any more ends at TradersPost too.
    two.ask({ op: 'unsubscribe', id: 'u', subscription_id: other })
    const got = await two.next()
    assert.deepEqual([got.type, got.id, got.subscription_id], ['unsubscribed', 'u', other])
    assert.equal((await theirs.next('unsubscribe')).subscription_id, second)
    one.close()
    assert.equal((await theirs.next('unsubscribe')).subscription_id, first)
})

test('what this server does not know goes on as it came', async t => {
    const world = await World.of(t)
    const app = await world.app()
    const phone = await app.phone(await app.signIn(), 'market')
    const mine = await phone.subscribe(['quotes'], { symbols: ['AAPL'] })
    const theirs = await world.fake.socket('market', 1)
    const text = (id: string): string =>
        `{"type":"new.thing","subscriptions":["${id}"],"price":"101.0","more":{},"none":[],"text":"é/x"}`
    theirs.say(text(await theirs.subscribed()))
    assert.equal(await phone.text(), text(mine))
})

test('numbers have no gaps for a device', async t => {
    const world = await World.of(t)
    const app = await world.app()
    const token = await app.signIn()
    const one = await app.phone(token, 'trading')
    const theirs = await world.fake.socket('trading', 1)
    await one.subscribe(['orders'])
    const first = await theirs.subscribed()
    const two = await app.phone(token, 'trading')
    await two.subscribe(['orders'])
    const second = await theirs.subscribed()
    theirs.say(order([first], { type: 'snapshot', part: 1 }))
    theirs.say(order([first], { type: 'snapshot', part: 2 }))
    theirs.say(order([second], { type: 'snapshot', part: 1 }))
    theirs.say(order([first, second]))
    assert.deepEqual([(await one.next()).seq, (await one.next()).seq, (await one.next()).seq], [1, 1, 2])
    assert.deepEqual([(await two.next()).seq, (await two.next()).seq], [1, 2])
})

test('a resync brings a snapshot to that device alone, and later ones keep their reason', async t => {
    const world = await World.of(t)
    const app = await world.app()
    const phone = await app.phone(await app.signIn(), 'trading')
    const theirs = await world.fake.socket('trading', 1)
    const mine = await phone.subscribe(['orders'])
    const first = await theirs.subscribed()
    const snapshot = async (id: string, reason: string): Promise<unknown> => {
        theirs.say(order([id], { type: 'snapshot', reason }))
        const got = await phone.next()
        assert.deepEqual([got.type, got.subscriptions], ['snapshot', [mine]])

        return got.reason
    }
    assert.equal(await snapshot(first, 'subscribe'), 'subscribe')
    phone.ask({ op: 'resync', id: 'r', subscription_id: mine })
    assert.equal((await theirs.next('unsubscribe')).subscription_id, first)
    const again = await theirs.subscribed()
    assert.notEqual(again, first)
    // One for each account.
    assert.equal(await snapshot(again, 'subscribe'), 'client_requested')
    assert.equal(await snapshot(again, 'subscribe'), 'client_requested')
    for (const reason of ['upstream_reconnected', 'access_changed', 'something_new']) {
        assert.equal(await snapshot(again, reason), reason)
    }

    phone.ask({ op: 'resync', id: 'r2', subscription_id: mine })
    const got = await phone.next()
    assert.deepEqual([got.id, got.code], ['r2', 'rate_limited'])
    phone.ask({ op: 'resync', id: 'r3', subscription_id: 'invented' })
    assert.equal((await phone.next()).code, 'not_found')
})

test('a refused subscription is told, and the connection stays', async t => {
    const world = await World.of(t)
    const app = await world.app()
    const phone = await app.phone(await app.signIn(), 'market')
    const theirs = await world.fake.socket('market', 1)
    theirs.refuses = 'nonsense'
    for (const id of ['bad', 'worse']) {
        phone.ask({ op: 'subscribe', id, channels: ['nonsense'] })
        const got = await phone.next()
        assert.deepEqual([got.type, got.id, got.code], ['error', id, 'not_found'])
    }
    // It was the only one, and neither the device nor this server is disconnected.
    await sleep(100)
    assert.deepEqual([phone.code, theirs.over], [undefined, false])
    await phone.subscribe(['quotes'], { symbols: ['AAPL'] })
    phone.ask({ op: 'dance', id: 'd' })
    const no = await phone.next()
    assert.deepEqual([no.id, no.code], ['d', 'invalid_command'])
    phone.ask({ op: 'ping', id: 'p' })
    const pong = await phone.next()
    assert.deepEqual([pong.type, pong.id], ['pong', 'p'])
    assert.equal(world.fake.connections('market'), 1)
})

test('a subscription that TradersPost ends is told', async t => {
    const world = await World.of(t)
    const app = await world.app()
    const phone = await app.phone(await app.signIn(), 'market')
    const mine = await phone.subscribe(['quotes'], { symbols: ['AAPL'] })
    const theirs = await world.fake.socket('market', 1)
    theirs.say({ type: 'unsubscribed', id: 'theirs', subscription_id: await theirs.subscribed() })
    assert.deepEqual(await phone.next(), { type: 'unsubscribed', subscription_id: mine })
})

test('nonsense ends a device', async t => {
    const app = await (await World.of(t)).app()
    const phone = await app.phone(await app.signIn(), 'market')
    phone.socket.send('nonsense')
    assert.equal((await phone.next()).reason, 'protocol_error')
    assert.equal(await phone.closed(), 4400)
    const other = await app.phone(await app.signIn(), 'market')
    other.socket.send('x'.repeat(40_000))
    assert.notEqual(await other.closed(), 1000)
})

test('a device gets nothing before it is greeted', async t => {
    const world = await World.of(t)
    const app = await world.app()
    const token = await app.signIn()
    world.fake.greets = false
    const phone = await app.dial(await app.ticket(token, 'trading'), 'trading')
    // What it asks too early waits.
    phone.ask({ op: 'subscribe', id: 'early', channels: ['orders'] })
    const theirs = await world.fake.socket('trading', 1)
    theirs.say({ type: 'access.changed', data: { added: [], removed: [] } })
    await sleep(100)
    assert.deepEqual(phone.got, [])
    theirs.hello()
    assert.equal((await phone.next()).type, 'hello')
    const got = await phone.next()
    assert.deepEqual([got.type, got.id], ['subscribed', 'early'])
    theirs.say({ type: 'access.changed', data: { added: [], removed: [] } })
    assert.equal((await phone.next()).type, 'access.changed')
})

test('your own code hears with no device connected', async t => {
    const world = await World.of(t)
    await (await world.withOwnCode()).signIn()
    const trading = await world.fake.socket('trading', 1)
    trading.say(order([await trading.subscribed()]))
    await until(() => world.heard.includes('order'), 'an order')
    const market = await world.fake.socket('market', 1)
    const subscriptions = [await market.subscribed()]
    market.say({ type: 'quote', subscriptions, ts: '2026-01-01T00:00:00Z', data: { quote: { symbol: 'AAPL' } } })
    await until(() => world.heard.includes('quote'), 'a price')
    assert.deepEqual(world.heard, ['order', 'quote'])
    assert.equal(world.fake.to('/v1/account').length, 1)
})

test('one subscription of your own can be for more than one connection', async t => {
    const world = await World.of(t)
    const app = await world.withOwnCode({
        start: who => who.subscribe({ channels: ['orders', 'quotes'], symbols: ['AAPL'] }),
    })
    await app.signIn()
    for (const endpoint of ['trading', 'market']) {
        const theirs = await world.fake.socket(endpoint, 1)
        theirs.say(order([await theirs.subscribed()]))
    }
    await until(() => world.heard.length === 2, 'both')
})

test('an error in your own code does not stop the server', async t => {
    const world = await World.of(t)
    const app = await world.withOwnCode({
        happened: async (_, message) => {
            world.heard.push(message.type)
            throw new Error('your code is wrong')
        },
    })
    const token = await app.signIn()
    const trading = await world.fake.socket('trading', 1)
    const id = await trading.subscribed()
    trading.say(order([id]))
    trading.say(order([id]))
    await until(() => world.heard.length === 2, 'two orders')
    assert.equal((await app.call('GET', '/hello', token)).status, 200)
})

test('a lost connection disconnects the devices, and comes back', async t => {
    const world = await World.of(t)
    const app = await world.withOwnCode()
    const token = await app.signIn()
    const phone = await app.phone(token, 'trading')
    await phone.subscribe(['orders'])
    ;(await world.fake.socket('trading', 1)).close()
    const goodbye = await phone.next()
    assert.deepEqual([goodbye.type, goodbye.reconnect_after_ms], ['goodbye', 1000])
    assert.equal(await phone.closed(), 4503)
    const again = await world.fake.socket('trading', 2)
    again.say(order([await again.subscribed()]))
    await until(() => world.heard.length > 0, 'an order after the connection was lost')
    await (await app.phone(token, 'trading')).subscribe(['orders'])
    assert.equal(world.fake.connections('trading'), 2)
})

test('signing out ends the live data of that device alone', async t => {
    const world = await World.of(t)
    const app = await world.app()
    const [mine, other] = [await app.signIn(), await app.signIn()]
    const [one, two] = [await app.phone(mine, 'trading'), await app.phone(other, 'trading')]
    assert.equal(world.fake.connections('trading'), 1)
    await app.signOut(mine)
    assert.equal(await one.closed(), 4403)
    await two.subscribe(['orders'])
    await app.signOut(other)
    assert.equal(await two.closed(), 4403)
    await (await world.fake.socket('trading', 1)).ended()
})

test('the others go on with a token that still works', async t => {
    const world = await World.of(t)
    const app = await world.app()
    const first = await app.signIn()
    await app.phone(first, 'trading')
    const second = await app.signIn()
    const two = await app.phone(second, 'trading')
    const connection = await world.fake.socket('trading', 1)
    assert.equal(connection.token, 'access-1')
    world.fake.refused = new Set(['access-1'])
    connection.close()
    assert.equal(await two.closed(), 4503)
    // The first sign-in is over at TradersPost, so the connection is made with the second.
    assert.equal((await world.fake.socket('trading', 2)).token, 'access-2')
    await (await app.phone(second, 'trading')).subscribe(['orders'])
    assert.equal((await app.call('GET', '/v1/account', first)).status, 401)
})

test('when the gateway takes no ticket of one sign-in, another is tried, and nobody is signed out', async t => {
    const world = await World.of(t)
    const app = await world.app()
    const first = await app.signIn()
    await app.phone(first, 'trading')
    const second = await app.signIn()
    await app.phone(second, 'trading')
    world.fake.refusedTickets = new Set(['access-1'])
    ;(await world.fake.socket('trading', 1)).close()
    assert.equal((await world.fake.socket('trading', 2)).token, 'access-2')
    assert.equal(world.fake.handshakes, 1)
    for (const token of [first, second]) {
        assert.equal((await app.call('GET', '/v1/account', token)).status, 200)
        await app.phone(token, 'trading')
    }
})

test('a person whose tickets are all refused stays signed in', async t => {
    const world = await World.of(t)
    const app = await world.app()
    const token = await app.signIn()
    world.fake.refusedTickets = new Set(['access-1'])
    const phone = await app.dial(await app.ticket(token, 'trading'), 'trading')
    assert.equal(await phone.closed(), 4503)
    await until(() => world.fake.handshakes >= 2, 'a second try')
    world.fake.refusedTickets.clear()
    await world.fake.socket('trading', 1)
    await app.phone(token, 'trading')
})

test('a ticket opens one connection, to its own endpoint', async t => {
    const app = await (await World.of(t)).app()
    const token = await app.signIn()
    const ticket = await app.ticket(token, 'trading')
    for (const [given, endpoint] of [
        [ticket, 'market'],
        [ticket, 'trading'],
        ['invented', 'trading'],
        [token, 'trading'],
    ] as const) {
        await assert.rejects(app.dial(given, endpoint), refusedWith(401))
    }
    await assert.rejects(app.dial(ticket, 'else'), refusedWith(404))
    await app.dial(await app.ticket(token, 'trading'), 'trading')
})

test('a device goes on with a ticket of its own', async t => {
    const app = await (await World.of(t)).app()
    const [mine, other] = [await app.signIn(), await app.signIn()]
    const phone = await app.phone(mine, 'market')
    phone.ask({ op: 'reauthorize', id: 'a', ticket: await app.ticket(mine, 'market') })
    const got = await phone.next()
    assert.deepEqual([got.type, got.id], ['reauthorized', 'a'])
    for (const ticket of ['invented', await app.ticket(other, 'market'), await app.ticket(mine, 'trading')]) {
        phone.ask({ op: 'reauthorize', id: 'b', ticket })
        assert.equal((await phone.next()).code, 'invalid_ticket')
    }
})

test('the client never gets a ticket or an address of TradersPost', async t => {
    const world = await World.of(t)
    const app = await world.app({ more: [{ method: 'POST', path: /.*/ }] })
    const token = await app.signIn()
    for (const path of ['/v1/streaming/sessions', '/v1/streaming/session%73']) {
        const { text } = await app.call('POST', path, token, '{}')
        assert.doesNotMatch(text, /access-1|\/socket\//, path)
    }
    const { text } = await app.call('POST', '/v1/streaming/sessions', token, '{}')
    const { endpoints, extra, limits } = JSON.parse(text)
    assert.equal(endpoints.market.url, `ws://127.0.0.1:${app.port}/stream/market`)
    assert.deepEqual([extra, limits.max_connections], [{}, 2])
})

test('a session that cannot be read is not passed on', async t => {
    const world = await World.of(t)
    const app = await world.app()
    const token = await app.signIn()
    for (const odd of ['{"endpoints": [{"ticket": "theirs"}]}', '{"ticket": "theirs"}', '"theirs"', 'theirs', '[]']) {
        world.fake.odd = odd
        const answer = await app.call('POST', '/v1/streaming/sessions', token, '{}')
        assert.deepEqual([answer.status, json(answer).code], [502, 'traderspost_failed'], odd)
        assert.doesNotMatch(answer.text, /theirs/)
    }
    // An endpoint that is not known here could have a ticket in it too.
    world.fake.odd = '{"endpoints": {"market": "theirs", "new": {"ticket": "theirs"}}}'
    const answer = await app.call('POST', '/v1/streaming/sessions', token, '{}')
    assert.deepEqual([answer.status, json(answer)], [201, { endpoints: {} }])
})

test('a device that does not read is dropped', async t => {
    const world = await World.of(t)
    const app = await world.app({ times: { hangUp: 100 } })
    const token = await app.signIn()
    const [slow, quick] = [await app.phone(token, 'market'), await app.phone(token, 'market')]
    const theirs = await world.fake.socket('market', 1)
    await slow.subscribe(['quotes'], { symbols: ['AAPL'] })
    const mine = await quick.subscribe(['quotes'], { symbols: ['MSFT'] })
    const [first, second] = [await theirs.subscribed(), await theirs.subscribed()]
    slow.socket.pause()
    for (let i = 0; i < 3000; i++) {
        theirs.say({ type: 'quote', subscriptions: [first], text: 'x'.repeat(20_000) })
    }
    theirs.say({ type: 'quote', subscriptions: [second], symbol: 'MSFT' })
    assert.deepEqual((await quick.next()).subscriptions, [mine])
    // What it had asked for is over, so it was cut off.
    assert.equal((await theirs.next('unsubscribe')).subscription_id, first)
    await until(() => app.relay.devices.count === 1, 'it is gone')
})

test('a device that is stuck is dropped in time', async t => {
    const world = await World.of(t)
    const app = await world.app({ times: { hangUp: 100, slowestWrite: 200 } })
    const slow = await app.phone(await app.signIn(), 'market')
    const theirs = await world.fake.socket('market', 1)
    await slow.subscribe(['quotes'], { symbols: ['AAPL'] })
    const first = await theirs.subscribed()
    slow.socket.pause()
    // Fewer than it may be behind.
    for (let i = 0; i < 900; i++) {
        theirs.say({ type: 'quote', subscriptions: [first], text: 'x'.repeat(20_000) })
    }
    assert.equal((await theirs.next('unsubscribe')).subscription_id, first)
    await until(() => app.relay.devices.count === 0, 'it is gone')
})

test('a process that is full refuses a device softly', async t => {
    const app = await (await World.of(t)).app()
    const token = await app.signIn()
    app.relay.devices.most = 1
    const phone = await app.phone(token, 'market')
    const ticket = await app.ticket(token, 'market')
    await assert.rejects(app.dial(ticket, 'market'), refusedWith(503))
    phone.close()
    await until(() => app.relay.devices.count === 0, 'the first one left')
    // The ticket was not used up.
    assert.equal((await (await app.dial(ticket, 'market')).next()).type, 'hello')
})

// --- Asleep or always on -----------------------------------------------------------------------------------------------

test('it sleeps when no client is connected', async t => {
    const world = await World.of(t)
    const app = await world.withOwnCode({ alwaysOn: false, times: { linger: 200 } })
    const token = await app.signIn()
    assert.equal((await app.call('GET', '/hello', token)).status, 200)
    await sleep(100)
    assert.equal(world.fake.connections('trading'), 0)
    for (const time of [1, 2]) {
        const phone = await app.phone(token, 'trading')
        const trading = await world.fake.socket('trading', time)
        const market = await world.fake.socket('market', time)
        trading.say(order([await trading.subscribed()]))
        await until(() => world.heard.length === time, 'an order')
        phone.close()
        await trading.ended()
        await market.ended()
    }
})

test('it also sleeps when a timer is early', async t => {
    const world = await World.of(t)
    const linger = 100
    const app = await world.app({ times: { linger } })
    const phone = await app.phone(await app.signIn(), 'trading')
    const trading = await world.fake.socket('trading', 1)
    // As on Linux, where it can be half a millisecond.
    const real = setTimeout
    t.mock.method(globalThis, 'setTimeout', (work: () => void, lasts: number) =>
        real(work, lasts >= linger && lasts < linger + 2 ? lasts - 30 : lasts),
    )
    phone.close()
    await trading.ended()
})

test('a client that comes back soon finds the same connection', async t => {
    const world = await World.of(t)
    const app = await world.app({ times: { linger: 300 } })
    const token = await app.signIn()
    ;(await app.phone(token, 'trading')).close()
    await sleep(150)
    const phone = await app.phone(token, 'trading')
    await sleep(300)
    await phone.subscribe(['orders'])
    assert.equal(world.fake.connections('trading'), 1)
})

test('subscribing outside your own code does nothing', async t => {
    const world = await World.of(t)
    const app = await world.app({
        more: [{ method: 'POST', path: /\/v1\/orders/ }],
        before: change => change.who.subscribe({ channels: ['orders'] }),
    })
    assert.equal((await app.call('POST', '/v1/orders', await app.signIn(), '{}')).status, 201)
    await sleep(50)
    assert.equal(world.fake.connections('trading'), 0)
    assert.match(app.logged.join(), /Nothing was subscribed/)
})

test('what your own code does is finished when it must stop', async t => {
    const world = await World.of(t)
    const app = await world.withOwnCode({
        happened: async (_, __, signal) => {
            world.heard.push('begins')
            await sleep(200)
            world.heard.push(`ends ${signal.aborted}`)
        },
    })
    await app.signIn()
    const trading = await world.fake.socket('trading', 1)
    const id = await trading.subscribed()
    trading.say(order([id]))
    trading.say(order([id]))
    await until(() => world.heard.length === 1, 'an order')
    await app.relay.stop()
    assert.deepEqual(world.heard, ['begins', 'ends true'])
})
