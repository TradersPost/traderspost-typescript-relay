# Rules for working on this package

For AI coding agents and for people. To build an app, use the template [traderspost-typescript-server](https://github.com/TradersPost/traderspost-typescript-server) instead. It does
the same as [traderspost-go-relay](https://github.com/TradersPost/traderspost-go-relay) and [traderspost-php-relay](https://github.com/TradersPost/traderspost-php-relay): a
change of what it does belongs in all of them.

`npm run check` has to pass before a change is done. The README says what is in which file.

1. **A token or ticket of TradersPost never leaves the server.** Not in an answer, a log or an error, and into the store only encrypted.
2. **A call is sent once.** `test/calls.test.ts` has a test that the HTTP client does not repeat one by itself. Keep it, and do not use `fetch()` for the calls.
3. **One renewal of a token at a time,** in all processes together. A refresh token works once.
4. **An outage signs nobody out.** Neither TradersPost nor the store may be down and cost somebody their sign-in. Nor does a ticket that the gateway refuses: only an
   answer of the API says that a sign-in is over.
5. **Your own code runs for a person in one process at a time.** The claim is given back only when the code has stopped.
6. **Nothing blocks.** Between two `await`s no other code runs, so what is checked there stays true. After an `await`, check it again.
7. **A promise that fails with nobody listening ends the process.** Await each one, or give it to `people.work()`.
8. **One slow device holds up nobody.** `Device.write()` never waits, and drops the device that is too far behind.
9. **The app is told when data is old.** When the connection to TradersPost is lost, the devices are disconnected.
10. **A device gets nothing before its `hello`.**
11. **A path is judged as it came.** It is not decoded and not tidied up before the check, and it is sent on as it was checked.
12. A change of what it does comes with a test, and the tests use no account and no network.
