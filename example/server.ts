/**
 * The server of an app: the app signs in and trades through it, and it hears what happens to their orders. Start it with
 * `node example/server.ts`.
 */

import { Scope } from '@traderspost/sdk'
import { Relay } from '../src/index.ts' // in your app: '@traderspost/relay'

const relay = new Relay({
    name: 'Example app',
    api: 'https://api.traderspost.io',
    address: 'http://localhost:8010',
    clientAddresses: ['http://localhost/'],
    allowed: [
        { method: 'GET', path: /\/v1\/(account|connections|connection-accounts)/ },
        { method: 'POST', path: /\/v1\/streaming\/sessions/ },
    ],
    scopes: [Scope.ReadAccount, Scope.ReadTrading, Scope.StreamTrading],

    // Your own code. It runs while the app is open, or with alwaysOn for as long as somebody is signed in.
    start(who) {
        who.subscribe({ channels: ['orders'] })
    },
    happened(who, message) {
        if (message.type === 'order') {
            console.log(`An order of ${who.name}: ${message.event}`)
        }
    },
})

await relay.serve(8010, '127.0.0.1')
