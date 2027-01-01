/** What is shared between the processes of an app, and what is left after a restart. */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Relay } from '../src/index.ts'
import { USUAL } from '../src/times.ts'
import { Vault } from '../src/vault.ts'
import { type App, json, OpenStore, SECRET, told } from './app.ts'
import { gate, until } from './until.ts'
import { order, World } from './world.ts'

test('a sign-in is still there after a restart', async t => {
    const world = await World.of(t)
    const store = new OpenStore()
    const token = await (await world.app({ store })).signIn()
    const again = await world.app({ store })
    assert.equal((await again.call('GET', '/v1/account', token)).status, 200)
    await again.signIn()
    assert.equal(world.fake.to('/oauth/register').length, 1)
    // With another secret nobody is signed in, and people can sign in again.
    const other = await world.app({ store, secret: 'x'.repeat(32) })
    assert.equal((await other.call('GET', '/v1/account', token)).status, 401)
    assert.equal((await other.call('GET', '/v1/account', await other.signIn())).status, 200)
})

test('a sign-in can begin in one process and end in another', async t => {
    const world = await World.of(t)
    const store = new OpenStore()
    const [one, two] = [await world.app({ store }), await world.app({ store })]
    const code = told(await two.comeBack({ code: 'tp-code' }, told(await one.ask(), 'state')), 'code')
    // Of two that come together only one gets it.
    const answers = await Promise.all([one.take(code), two.take(code)])
    assert.deepEqual(answers.map(answer => answer.status).sort(), [200, 400])
})

test('processes share one renewal', async t => {
    const world = await World.of(t)
    const store = new OpenStore()
    const apps = [await world.app({ store }), await world.app({ store })]
    world.fake.lasts = 30
    const token = (await apps[0]?.signIn()) ?? ''
    world.fake.lasts = 3600
    const answers = await Promise.all([...apps, ...apps, ...apps].map(app => app.call('GET', '/v1/account', token)))
    assert.ok(answers.every(answer => answer.status === 200))
    assert.equal(world.fake.to('/oauth/token').length, 2)
})

test('signing out in one process counts in the other', async t => {
    const world = await World.of(t)
    const store = new OpenStore()
    const one = await world.app({ store })
    const two = await world.app({ store, times: { checkEvery: 50 } })
    const token = await one.signIn()
    const phone = await two.phone(token, 'trading')
    await one.signOut(token)
    assert.equal(await phone.closed(), 4403)
    assert.equal((await two.call('GET', '/v1/account', token)).status, 401)
})

test('nobody is signed out when the store fails', async t => {
    const world = await World.of(t)
    const store = new OpenStore()
    const one = await world.app({ store })
    const token = await one.signIn()
    store.broken = true
    assert.equal((await one.call('GET', '/v1/account', token)).status, 200)
    const two = await world.app({ store })
    const answer = await two.call('GET', '/v1/account', token)
    assert.equal(answer.status, 503)
    assert.doesNotMatch(answer.text, /gone/)
    store.broken = false
    assert.equal((await two.call('GET', '/v1/account', token)).status, 200)
})

test('it says that nothing was sent when the store fails while a token is renewed', async t => {
    const world = await World.of(t)
    const store = new OpenStore()
    const app = await world.app({ store, more: [{ method: 'POST', path: /\/v1\/orders/ }] })
    world.fake.lasts = 30
    const token = await app.signIn()
    store.broken = true
    const answer = await app.call('POST', '/v1/orders', token, '{}')
    assert.deepEqual([answer.status, json(answer).code], [503, 'not_ready'])
    assert.equal(world.fake.to('/v1/orders').length, 0)
    store.broken = false
    assert.equal((await app.call('POST', '/v1/orders', token, '{}')).status, 201)
})

test('the store never gets a token that can be read', async t => {
    const world = await World.of(t)
    const store = new OpenStore()
    const app = await world.app({ store })
    const token = await app.signIn()
    const ticket = await app.ticket(token, 'trading')
    assert.equal((await app.call('GET', '/hello', token)).status, 200)
    assert.ok(store.values.size >= 6)
    for (const [key, value] of store.values) {
        for (const secret of [token, ticket, 'access-', 'refresh-', 'Test account']) {
            assert.ok(!key.includes(secret) && !Buffer.from(value).includes(secret))
        }
    }
})

test('a value only opens at its own key and in its time', async () => {
    const store = new OpenStore()
    const vault = new Vault(store, SECRET, USUAL, { warn: () => undefined, error: () => undefined })
    const later = new Date(Date.now() + 3600_000)
    const sealed = (key: string): Uint8Array => store.values.get(key) ?? new Uint8Array()
    await vault.save('session/one', { is: 'mine' }, later.getTime())
    assert.deepEqual(await vault.load('session/one'), { is: 'mine' })
    await store.put('session/two', sealed('session/one'), later)
    assert.equal(await vault.load('session/two'), null)
    await store.put('session/three', sealed('session/one').slice(0, 30), later)
    assert.equal(await vault.load('session/three'), null)
    // Also when the store gives it for too long.
    await vault.save('session/old', { is: 'mine' }, Date.now() - 1000)
    await store.put('session/old', sealed('session/old'), later)
    assert.equal(await vault.load('session/old'), null)
})

test('a store needs a long secret', () => {
    const made = (secret?: string): Relay =>
        new Relay({
            name: 'test',
            api: 'http://127.0.0.1',
            address: 'http://127.0.0.1',
            clientAddresses: [],
            allowed: [],
            scopes: [],
            store: new OpenStore(),
            secret,
        })
    assert.throws(() => made('short'), /32 characters/)
    assert.throws(() => made(), /32 characters/)
    made(SECRET)
})

test('a server that is always on goes on after a restart', async t => {
    const world = await World.of(t)
    const how = { store: new OpenStore(), times: { claimLasts: 5000, claimEvery: 20, checkEvery: 50 } }
    const one = await world.withOwnCode(how)
    await one.signIn()
    await world.fake.socket('trading', 1)
    // The second process waits while the first one runs the code, and takes over when that one ends.
    await world.withOwnCode(how)
    await sleep(100)
    assert.equal(world.fake.connections('trading'), 1)
    await one.relay.stop()
    await world.withOwnCode(how)
    const trading = await world.fake.socket('trading', 2)
    trading.say(order([await trading.subscribed()]))
    await until(() => world.heard.length > 0, 'an order')
    await sleep(100)
    assert.deepEqual(world.heard, ['order'])
    assert.equal(world.fake.connections('trading'), 2)
    assert.equal(world.fake.to('/v1/account').length, 1)
})

test('another process waits for code that is slow to stop', async t => {
    const world = await World.of(t)
    const store = new OpenStore()
    const goOn = gate()
    const process = (name: string): Promise<App> =>
        world.withOwnCode({
            store,
            times: { claimLasts: 100, claimEvery: 20, checkEvery: 50 },
            start: async (who, signal) => {
                world.heard.push(name)
                signal.addEventListener('abort', () => world.heard.push(`${name} must stop`))
                who.subscribe({ channels: ['orders'] })
                if (name === 'one') {
                    await goOn.promise
                }
            },
        })

    const one = await process('one')
    await one.signIn()
    await until(() => world.heard.length === 1, 'the code starts')
    await process('two')
    const stopping = one.relay.stop()
    await sleep(400)
    assert.deepEqual(world.heard, ['one', 'one must stop'])
    goOn.resolve()
    await stopping
    await until(() => world.heard.includes('two'), 'the other process goes on')
})

/** Another process may have the claim by then. */
test('your own code stops when the store is gone for too long', async t => {
    const world = await World.of(t)
    const store = new OpenStore()
    const app = await world.withOwnCode({ store, times: { claimLasts: 10_300, claimEvery: 50 } })
    await app.signIn()
    const trading = await world.fake.socket('trading', 1)
    store.broken = true
    await trading.ended()
})

test('a client can use any process', async t => {
    const world = await World.of(t)
    const store = new OpenStore()
    const [one, two] = [await world.app({ store }), await world.app({ store })]
    const phone = await two.dial(await one.ticket(await one.signIn(), 'market'), 'market')
    assert.equal((await phone.next()).type, 'hello')
    await phone.subscribe(['quotes'], { symbols: ['AAPL'] })
    assert.equal(world.fake.connections('market'), 1)
})
