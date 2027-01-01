# traderspost-typescript-relay

**An npm package for the server of a trading app on [TradersPost](https://traderspost.io), for Node.** It stands between your app and TradersPost. To the app it looks like TradersPost, so the app uses a
[TradersPost SDK](https://docs.traderspost.io) as always, with your address as its base URL. Your server holds the tokens and the live connections, decides
which calls the app may make, and runs your own code. You do not need it for an app that talks to TradersPost by itself.

You need Node 24 or newer. The package is not on npm yet, so say where it is:

```bash
npm install https://github.com/TradersPost/traderspost-typescript-relay/releases/download/v0.1.0/traderspost-relay-0.1.0.tgz
```

npm 12 refuses such an address unless the `.npmrc` of your app has the line `allow-remote=root`.

[`example/server.ts`](example/server.ts) is a whole server.

**To start an app, copy the template** [traderspost-typescript-server](https://github.com/TradersPost/traderspost-typescript-server).

**The public API is not open to everyone yet.** The [documentation](https://docs.traderspost.io) has the news.

- **It can sleep.** It connects to TradersPost when a device connects, and disconnects half a minute after the last one left. Then it holds nothing open, and
  the next device wakes it. With `alwaysOn` your own code runs for everybody who is signed in, with no device connected and again after a restart. That needs
  a host that never sleeps.
- **You decide where sign-ins are kept.** Without a `store` they are in memory and end with the process. Write the five functions of
  [`Store`](src/store.ts) for your database, and set a `secret` of 32 characters or more: what the store gets is encrypted with it.
- **More than one process can run,** behind any load balancer, with the same store and secret. One of them renews a token at a time, and your own code runs for a
  person in one of them. When that process dies, another goes on with it within two minutes.
- **`before` sees every change before it is sent,** and can change it or refuse it. `after` gets the answer. A call is never sent twice.
- **`happened` can hear a thing twice, and miss one.** After an interruption there is a new snapshot: compare it with what you knew, and look at the open orders
  before you send one.
- The devices of a person share one connection for each kind of data in a process, and with it the
  [limits of a connection](https://docs.traderspost.io/docs/developer-resources/public-api-streaming).

Everybody trades only in accounts of their own: never use the sign-in of one person for another.

## It is one program that keeps running

One process serves everybody at the same time, in one thread. So:

- **Your own code must not hold up the others.** While it computes for a second, or reads a file with `readFileSync()`, nobody else is served. Use `await`, and put long
  computations into a [worker thread](https://nodejs.org/api/worker_threads.html). When your code blocks for a minute, another process can take it over while it still runs.
- **Your own code is told when it has to stop:** the `signal` of `start` and `happened` is aborted. Finish what you do, such as an order, and begin nothing new. Give
  the signal to what can wait for long, such as `fetch()`. Nothing else can stop JavaScript, so another process only goes on when yours has ended.
- **An error that nobody catches ends the process,** as always in Node. Errors in `start`, `happened`, `before`, `after` and your own calls are caught, but not those of
  a promise that you do not `await`.
- **The system limits how many connections a process has.** A third of them is for devices, and the next ones are refused with a 503 and try again. Raise the limit
  of open files for more.

`serve()` starts the web server of Node. To put the relay into a server of your own, give it `relay.onRequest` and `relay.onUpgrade`, and call `start()` before and
`stop()` after. Nothing may read the body of a request before the relay does:

```ts
const server = createServer(relay.onRequest).on('upgrade', relay.onUpgrade)
```

Do not write the address of a request into a log: that of a sign-in has a code in it.

## What it is made with

- [@traderspost/sdk](https://github.com/TradersPost/traderspost-typescript-sdk), the SDK. It keeps the live connections to TradersPost.
- [ws](https://github.com/websockets/ws) for the WebSockets, as Node has no server for them. The SDK uses it too, and it needs nothing else.

The web server, the calls and the encryption are those of Node itself. There are few addresses, so a web framework would save nothing. The calls do not use
`fetch()`: it changes some paths, and sends a call again after some answers.

## Work on it

```bash
npm ci
npm run check
```

That checks the format, the rules and the types, runs the tests and builds `dist/`. The tests need no account and no network: they start a pretend TradersPost on this
computer.

| File in `src/` | What is in it |
| ---- | ------------- |
| `index.ts`, `relay.ts`, `config.ts`, `refused.ts` | What you call |
| `store.ts`, `vault.ts` | What is kept, and its encryption |
| `sign-in.ts`, `sessions.ts`, `tokens.ts` | The sign-in, and the renewal of tokens |
| `calls.ts`, `api.ts` | The calls |
| `people.ts`, `member.ts`, `line.ts`, `tap.ts` | The live data, shared by the devices of a person |
| `devices.ts`, `device.ts`, `frame.ts` | The connections of the devices |
| `own-code.ts` | Runs your own code, in one process at a time |
| `serve.ts`, `web.ts`, `times.ts`, `waiting.ts` | The web server, and small helpers |

Only what `index.ts` exports is for others. The rest can change at any time.

## License

[Apache 2.0](LICENSE)
