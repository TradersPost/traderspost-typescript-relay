import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { test } from 'node:test'
import { mostFiles } from '../src/serve.ts'
import { listen } from './fake.ts'
import { until } from './until.ts'
import { World } from './world.ts'

test('serve() listens until it is told to stop, and waits for your own code', async t => {
    const world = await World.of(t)
    const app = await world.app()
    const stop = new AbortController()
    const free = createServer()
    const port = Number(new URL(await listen(free)).port)
    free.close()
    const over = app.relay.serve(port, '127.0.0.1', stop.signal)
    const about = `http://127.0.0.1:${port}/.well-known/oauth-authorization-server`
    await until(() => app.relay.devices.most < Number.POSITIVE_INFINITY, 'it listens')
    assert.equal((await fetch(about)).status, 200)
    stop.abort()
    await over
    await assert.rejects(fetch(about))
})

test('a question for another protocol is answered as always', async t => {
    const app = await (await World.of(t)).app()
    // With a server of your own it is refused, and the server goes on.
    const socket = connect(app.port, '127.0.0.1')
    let got = ''
    socket.on('data', part => {
        got += part
    })
    socket.write('GET /hello HTTP/1.1\r\nHost: here\r\nConnection: Upgrade\r\nUpgrade: h2c\r\n\r\n')
    await until(() => got.startsWith('HTTP/1.1 404'), 'an answer')
    await until(() => socket.destroyed, 'the end')
})

test('it knows how many files it can have open', () => {
    assert.ok(mostFiles() > 100)
})
