import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Api } from '../src/api.ts'
import { Refused } from '../src/index.ts'
import { json } from './app.ts'
import { listen } from './fake.ts'
import { World } from './world.ts'

test('only allowed calls are passed on', async t => {
    const world = await World.of(t)
    const app = await world.app({ more: [{ method: 'GET', path: /\/v1\/strategies\/[^/]+/ }] })
    assert.equal((await app.call('GET', '/v1/account')).status, 401)
    assert.equal((await app.call('GET', '/hello', 'invented')).status, 401)
    const token = await app.signIn()
    for (const path of [
        '/v1/connection-accounts/abc/positions/BTC%2FUSD?cursor=a%2Fb&limit=5',
        '/v1/connection-accounts/abc/positions/BRK.B',
    ]) {
        assert.deepEqual(json(await app.call('GET', path, token)), { asked: path })
    }

    const before = world.fake.calls.length
    for (const [method, path] of [
        ['POST', '/v1/connection-accounts/abc/orders'],
        ['DELETE', '/v1/strategies/abc'],
        ['GET', '/v1//evil'],
        ['POST', '/v1/streaming/sessions/more'],
    ] as const) {
        assert.equal((await app.call(method, path, token)).status, 403, path)
    }
    assert.equal(world.fake.calls.length, before)
})

test('a path that leads to another one is refused, whatever is allowed', async t => {
    const world = await World.of(t)
    const app = await world.app({ more: [{ method: 'GET', path: /.*/s }] })
    const token = await app.signIn()
    const before = world.fake.calls.length
    for (const path of [
        '/v1/../oauth/token',
        '/v1/a/../account',
        '/v1/a/./account',
        '/v1/strategies/..',
        '/v1/strategies/.',
        '/v1/strategies/..?a=b',
        '/v1/strategies/a%2F..',
        '/v1/strategies/..%2fa',
        '/v1/strategies/a%5C..',
        '/v1/strategies/a\\..',
        '/v1/strategies/..\\a',
        '/v1/%2e%2e/oauth/token',
        '/v1/.%2E/oauth/token',
        '/v1/a%2eb',
    ]) {
        const answer = await app.call('GET', path, token)
        assert.deepEqual([answer.status, json(answer).code], [403, 'not_allowed_here'], path)
    }
    assert.equal((await app.call('GET', '/oauth/../v1/account', token)).status, 404)
    assert.equal(world.fake.calls.length, before)
    for (const path of ['/v1/assets/BTC%2FUSD', '/v1/assets/BRK.B', '/v1/assets/...']) {
        assert.deepEqual(json(await app.call('GET', path, token)), { asked: path })
    }
})

test('a call of your own can have a part that changes', async t => {
    const app = await (await World.of(t)).app()
    const token = await app.signIn()
    assert.deepEqual(json(await app.call('GET', '/notes/a%2Fb', token)), { id: 'a/b' })
    assert.equal((await app.call('GET', '/notes/a/b', token)).status, 404)
    assert.equal((await app.call('GET', '/notes/%', token)).status, 404)
    assert.equal((await app.call('POST', '/echo', token, 'louder')).text, 'LOUDER')
})

test('a call is sent once, even without an answer', async t => {
    const world = await World.of(t)
    const app = await world.app({ more: [{ method: 'POST', path: /\/v1\/orders/ }] })
    const token = await app.signIn()
    world.fake.silent = true
    const answer = await app.call('POST', '/v1/orders', token, '{"symbol": "AAPL"}')
    assert.deepEqual([answer.status, json(answer).code], [504, 'no_answer'])
    assert.deepEqual(
        world.fake.to('/v1/orders').map(one => [one.key, one.body]),
        [['one', '{"symbol": "AAPL"}']],
    )
})

/** Some libraries send a call again when the connection was used before, or after some answers. */
test('the HTTP client never sends a call again', async t => {
    let count = 0
    const server = createServer((request, response) => {
        if (request.url === '/first') {
            response.end()
        } else if (request.url === '/elsewhere') {
            count++
            response.writeHead(421).end()
        } else if (request.url === '/moved') {
            count++
            response.writeHead(307, { Location: '/first' }).end()
        } else {
            count++
            request.socket.destroy()
        }
    })
    const api = new Api(await listen(server))
    t.after(() => server.close().closeAllConnections())
    const none = Buffer.alloc(0)
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
        for (const [path, status] of [
            ['/', 504],
            ['/elsewhere', 421],
            ['/moved', 307],
        ] as const) {
            count = 0
            assert.equal((await api.send('GET', '/first', {}, none)).status, 200)
            const came = await api.send(method, path, { 'Idempotency-Key': 'one' }, none).catch((no: Refused) => no)
            assert.deepEqual([came.status, count], [status, 1], `${method} ${path}`)
        }
    }
})

test('no cookie is remembered', async t => {
    const world = await World.of(t)
    const app = await world.app()
    const token = await app.signIn()
    for (let i = 0; i < 2; i++) {
        assert.equal((await app.call('GET', '/v1/account', token)).headers['set-cookie'], undefined)
    }
    assert.ok(world.fake.calls.every(one => one.cookie === undefined))
})

test('calls that come together share one renewal', async t => {
    const world = await World.of(t)
    const app = await world.app()
    world.fake.lasts = 30
    const token = await app.signIn()
    world.fake.lasts = 3600
    const answers = await Promise.all(Array.from({ length: 5 }, () => app.call('GET', '/v1/account', token)))
    assert.deepEqual(
        answers.map(one => one.status),
        [200, 200, 200, 200, 200],
    )
    assert.equal(world.fake.to('/oauth/token').length, 2)
    assert.ok(world.fake.to('/v1/account').every(one => one.token === 'access-2'))
})

test('a renewal goes on when the caller gives up', async t => {
    const world = await World.of(t)
    const app = await world.app()
    world.fake.lasts = 30
    const token = await app.signIn()
    world.fake.lasts = 3600
    const socket = connect(app.port, '127.0.0.1')
    await once(socket, 'connect')
    socket.write(`GET /v1/account HTTP/1.1\r\nHost: here\r\nAuthorization: Bearer ${token}\r\n\r\n`)
    await sleep(5)
    socket.destroy()
    assert.equal((await app.call('GET', '/v1/account', token)).status, 200)
    assert.equal(world.fake.to('/oauth/token').length, 2)
})

test('nobody is signed out while TradersPost is down', async t => {
    const world = await World.of(t)
    const app = await world.app()
    world.fake.lasts = 30
    const token = await app.signIn()
    world.fake.silent = true
    for (const path of ['/v1/account', '/hello']) {
        assert.equal((await app.call('GET', path, token)).status, 503)
    }
    assert.equal(world.fake.to('/v1/account').length, 0)
    world.fake.silent = false
    assert.equal((await app.call('GET', '/v1/account', token)).status, 200)
})

test('a sign-in ends when the new tokens were lost', async t => {
    const world = await World.of(t)
    const app = await world.app()
    world.fake.lasts = 30
    const token = await app.signIn()
    world.fake.lost = true
    assert.equal((await app.call('GET', '/v1/account', token)).status, 503)
    world.fake.lost = false
    for (const path of ['/v1/account', '/hello']) {
        assert.equal((await app.call('GET', path, token)).status, 401)
    }
    assert.equal(world.fake.to('/oauth/token').length, 3)
})

test('a call can be too large', async t => {
    const world = await World.of(t)
    const app = await world.app({ more: [{ method: 'POST', path: /\/v1\/orders/ }] })
    const token = await app.signIn()
    assert.equal((await app.call('POST', '/v1/orders', token, 'x'.repeat(1 << 20))).status, 201)
    assert.equal((await app.call('POST', '/v1/orders', token, 'x'.repeat((1 << 20) + 1))).status, 413)
    // Also when it does not say how large it is.
    const body = new ReadableStream({
        pull: async part => {
            part.enqueue(new Uint8Array(1 << 20))
            await sleep(1)
        },
    })
    const answer = await fetch(`http://127.0.0.1:${app.port}/v1/orders`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body,
        duplex: 'half',
    })
    assert.equal(answer.status, 413)
    assert.equal(world.fake.to('/v1/orders').length, 1)
})

test('a refused renewal is a 401', async t => {
    const world = await World.of(t)
    const app = await world.app()
    world.fake.lasts = 30
    for (const path of ['/hello', '/v1/account']) {
        const token = await app.signIn()
        world.fake.refreshTokens.clear()
        assert.equal((await app.call('GET', path, token)).status, 401)
        assert.equal(world.fake.to('/v1/account').length, 0)
    }
})

test('a refresh token that was not spent is kept', async t => {
    const world = await World.of(t)
    const app = await world.app()
    world.fake.lasts = 30
    const token = await app.signIn()
    world.fake.busy = true
    assert.equal((await app.call('GET', '/v1/account', token)).status, 503)
    world.fake.busy = false
    assert.equal((await app.call('GET', '/v1/account', token)).status, 200)
})

test('what TradersPost refuses is refused here too', async t => {
    const world = await World.of(t)
    const app = await world.app()
    const token = await app.signIn()
    world.fake.closed = true
    for (const path of ['/hello', '/v1/account']) {
        const answer = await app.call('GET', path, token)
        assert.deepEqual([answer.status, answer.headers['content-type']], [401, 'application/problem+json'])
    }
})

test('your own code can change or refuse an order', async t => {
    const world = await World.of(t)
    const heard: unknown[] = []
    const app = await world.app({
        more: [{ method: 'POST', path: /\/v1\/connection-accounts\/[^/]+\/orders/ }],
        before: change => {
            if (change.body.includes('GME')) {
                throw new Refused(403, 'not_this_one', 'This app does not trade it.')
            }
            change.body = change.body.replace('100', '10')
        },
        after: change => {
            heard.push([change.who.name, change.status, change.answer])
            throw new Error('your code is wrong')
        },
    })
    const token = await app.signIn()
    const path = '/v1/connection-accounts/a/orders'
    assert.equal(json(await app.call('POST', path, token, '{"symbol": "GME"}')).code, 'not_this_one')
    assert.equal((await app.call('POST', path, token, '{"symbol": "AAPL", "quantity": "100"}')).status, 201)
    assert.deepEqual(
        world.fake.to(path).map(one => one.body),
        ['{"symbol": "AAPL", "quantity": "10"}'],
    )
    assert.deepEqual(heard, [['Test account', 201, '{"order": {"id": "o1"}}']])
})

test('an error in a call of your own tells nothing', async t => {
    const app = await (await World.of(t)).app()
    app.relay.handle('GET /wrong', () => {
        throw new Error('a secret of yours')
    })
    const answer = await app.call('GET', '/wrong', await app.signIn())
    assert.deepEqual([answer.status, json(answer).detail], [500, 'This did not work.'])
})
