import assert from 'node:assert/strict'
import { test } from 'node:test'
import { REGISTERED, SESSION } from '../src/times.ts'
import { CLIENT, json, told } from './app.ts'
import { ACCOUNT } from './fake.ts'
import { World } from './world.ts'

test('the client gets a token of this server, and never one of TradersPost', async t => {
    const world = await World.of(t)
    const app = await world.app()
    const back = await app.comeBack()
    assert.ok(String(back.headers.location).startsWith(`${CLIENT}?`))
    assert.deepEqual([told(back, 'state'), told(back, 'iss')], ['mine', `http://127.0.0.1:${app.port}`])
    const { text } = await app.take(told(back, 'code'))
    assert.doesNotMatch(text, /access-1|refresh/)

    const token = await app.signIn()
    assert.equal((await app.call('GET', '/v1/account', token)).text, ACCOUNT)
    assert.deepEqual(json(await app.call('GET', '/hello', token)), { hello: 'Test account' })
    // Once more to learn who it is.
    assert.deepEqual(
        world.fake.to('/v1/account').map(one => one.token),
        ['access-2', 'access-2', 'access-2'],
    )
})

test('a sign-in only goes back to the client', async t => {
    const app = await (await World.of(t)).app()
    for (const address of [
        'https://evil.test/',
        'com.example.app://other',
        'http://localhost.evil.test/',
        'http://localhost/x',
        'http://localhost:80@evil.test/',
        '',
    ]) {
        assert.equal((await app.ask(address)).status, 400, address)
    }
    assert.equal((await app.ask('http://localhost:8081')).status, 302)
})

test('it never asks for real money', async t => {
    const app = await (await World.of(t)).app()
    const asked = await app.ask(CLIENT, 'read:account write:trading:live write:trading:paper')
    assert.equal(told(asked, 'scope'), 'read:account write:trading:paper')
})

test('a code works once, and only for the one who asked', async t => {
    const app = await (await World.of(t)).app()
    assert.deepEqual(json(await app.take(told(await app.comeBack(), 'code'), 'w'.repeat(43))), {
        error: 'invalid_grant',
    })
    const code = told(await app.comeBack(), 'code')
    assert.equal((await app.take(code)).status, 200)
    assert.equal((await app.take(code)).status, 400)
})

test('the person can say no', async t => {
    const app = await (await World.of(t)).app()
    assert.equal(told(await app.comeBack({ error: 'access_denied' }), 'error'), 'access_denied')
    assert.equal((await app.call('GET', '/oauth/back?state=invented&code=x')).status, 400)
})

test('signing out ends it at TradersPost too', async t => {
    const world = await World.of(t)
    const app = await world.app()
    const token = await app.signIn()
    assert.equal((await app.signOut(token)).status, 200)
    assert.match(world.fake.to('/oauth/revoke')[0]?.body ?? '', /refresh-1/)
    assert.equal((await app.call('GET', '/v1/account', token)).status, 401)
})

test('it registers again before TradersPost forgets it', async t => {
    const world = await World.of(t)
    let ahead = 0
    const app = await world.app({ times: { now: () => Date.now() + ahead } })
    await app.signIn()
    world.fake.lasts = 40 * 24 * 3600
    const token = await app.signIn()
    assert.equal(world.fake.to('/oauth/register').length, 1)
    ahead = REGISTERED + 1000
    await app.signIn()
    await app.signIn()
    assert.equal(world.fake.to('/oauth/register').length, 2)
    assert.equal((await app.call('GET', '/v1/account', token)).status, 200)
    ahead = SESSION + 1000
    assert.equal((await app.call('GET', '/v1/account', token)).status, 401)
})

test('a page of the client may ask', async t => {
    const app = await (await World.of(t)).app()
    for (const path of ['/.well-known/oauth-authorization-server', '/v1/account']) {
        assert.equal((await app.call('GET', path)).headers['access-control-allow-origin'], '*')
    }
    const answer = await fetch(`http://127.0.0.1:${app.port}/v1/account`, {
        method: 'OPTIONS',
        headers: { 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' },
    })
    assert.equal(answer.status, 204)
    assert.equal(answer.headers.get('access-control-allow-headers'), 'authorization')
})
