# @signalk/mdns

[![npm](https://img.shields.io/npm/v/@signalk/mdns)](https://npmjs.com/package/@signalk/mdns)
[![CI](https://github.com/SignalK/mdns/actions/workflows/ci.yml/badge.svg)](https://github.com/SignalK/mdns/actions/workflows/ci.yml)

Multicast DNS ([RFC 6762](https://datatracker.ietf.org/doc/html/rfc6762)) and DNS-Based Service Discovery
([RFC 6763](https://datatracker.ietf.org/doc/html/rfc6763)) in pure TypeScript, for any Node.js project.

This is a maintained fork of [`@astronautlabs/mdns`](https://github.com/astronautlabs/mdns). We forked it because
pull requests to the original went unattended and it appears to be unmaintained.

[Signal K Server](https://github.com/SignalK/signalk-server) uses it to announce itself and to discover other
servers, so it is optimised for small computers and changing networks. This library is not specific to Signal K,
which makes it suitable for other applications as well.

See the [release notes](https://github.com/SignalK/mdns/releases) for what has changed since the fork.

It has no native dependencies and works alongside OS-level implementations such as Avahi or Bonjour, as long as the
platform lets several programs listen on the mDNS port (modern Linux, macOS and Windows do).

Requires Node.js 22.12 or newer.

```
npm install @signalk/mdns
```

## Usage

The examples use `_signalk-ws._tcp`, the WebSocket service of a Signal K server. Any other DNS-SD service type works
the same way.

### Advertise a service

```ts
import { Advertisement } from '@signalk/mdns'

const ad = new Advertisement('_signalk-ws._tcp', 3000, {
  name: 'endurance', // instance name, defaults to the host name
  txt: { vname: 'Endurance', roles: 'master, main' }
})
ad.on('error', console.error).start()

// Withdraw the advertisement on shutdown so that peers remove the service immediately
process.once('SIGINT', () => ad.stop(false, () => process.exit()))
```

### Discover services

A `Browser` finds every instance of a service type and keeps reporting changes until it is stopped.

```ts
import { Browser } from '@signalk/mdns'

new Browser('_signalk-ws._tcp')
  .on('serviceUp', (service) =>
    console.log('up', service.name, service.host, service.port, service.txt)
  )
  .on('serviceDown', (service) => console.log('down', service.name))
  .on('error', console.error)
  .start()
```

### Query a known name

`MulticastDNS` asks once for records of a name you already know, and rejects if nothing answers in time.

```ts
import { MulticastDNS } from '@signalk/mdns'

const { target, port } = await MulticastDNS.SRV('endurance._signalk-ws._tcp.local')
const { txt } = await MulticastDNS.TXT('endurance._signalk-ws._tcp.local')
const address = await MulticastDNS.A(target)
```

`MulticastDNS.query()` returns the records themselves, including those sent along with the answer.

```ts
import { MulticastDNS, SRVRecord } from '@signalk/mdns'

const { answer, related } = await MulticastDNS.query<SRVRecord>(
  'endurance._signalk-ws._tcp.local',
  'SRV'
)
```

## Input limits

`Advertisement` and `Browser` throw a `ValidationError` for input that breaks these rules.

| Input                  | Rule                                                                                                |
| ---------------------- | --------------------------------------------------------------------------------------------------- |
| Service type           | `_name._tcp` or `_name._udp`                                                                        |
| Service name           | `_`, then up to 15 letters, digits and single hyphens, at least one letter, no hyphen at either end |
| Instance and host name | at most 63 bytes, no control characters                                                             |
| Port                   | 1 to 65535                                                                                          |
| TXT key                | printable ASCII without `=`, unique regardless of case                                              |
| TXT value              | string, number, boolean or Buffer                                                                   |
| TXT size               | at most 255 bytes per entry and 1300 bytes in total                                                 |

## RFC conformance

Each requirement of the two RFCs has an id and is tied to the tests that check it.

<!-- conformance:start -->

| RFC                                                   | Progress | Covered    | Known gaps | Untested | Deviations                                            |
| ----------------------------------------------------- | -------- | ---------- | ---------- | -------- | ----------------------------------------------------- |
| [6762](https://www.rfc-editor.org/rfc/rfc6762) mDNS   | 85.9 %   | 170 of 198 | 23         | 5        | [2](docs/conformance/README.md#deliberate-deviations) |
| [6763](https://www.rfc-editor.org/rfc/rfc6763) DNS-SD | 92.1 %   | 35 of 38   | 3          | 0        | 0                                                     |

<!-- conformance:end -->

The [conformance overview](docs/conformance/README.md) lists every section and the
[known gaps](docs/conformance/README.md#known-gaps). Where the library does not follow a
recommendation on purpose, the [deliberate deviations](docs/conformance/README.md#deliberate-deviations)
give the reason. `npm run conformance` updates the overview and the table above.

## Deviations from the RFCs

Where the library does not follow a recommendation on purpose.

| Recommendation                                                                                                                    | What the library does | Why                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Set the QU bit on probes and first queries ([RFC 6762, sections 5.4 and 8.1](https://www.rfc-editor.org/rfc/rfc6762#section-5.4)) | never sets it         | A unicast reply goes to port 5353, which the process often shares with Avahi or Bonjour. The kernel may then hand the reply to the other responder, and a conflict would go unnoticed. |

## Development

```
npm install
npm run build      # compile to dist/
npm run test:ci    # build, typecheck and run the tests that need no real network
npm test           # build and run all tests, including those that advertise and browse on your network
npm run format     # apply Prettier and ESLint fixes
```

Pull requests are welcome. CI runs `test:ci` and `ci-lint`. Pull request titles and commits follow the Angular style
of [Conventional Commits](https://www.conventionalcommits.org/) (`fix: ...`, `feat: ...`), since they determine the
label, the release notes and the next version; [CONTRIBUTING.md](CONTRIBUTING.md) has the details.

## Acknowledgements

This library is based on [`@astronautlabs/mdns`](https://github.com/astronautlabs/mdns), written by
[Astronaut Labs](https://astronautlabs.com/) as part of their broadcast suite. It builds on
[`dnssd.js`](https://gitlab.com/gravitysoftware/dnssd.js) by Sterling DeMille and Thomas Silvestre of
Gravity Software, which in turn is based on [`mdns`](https://github.com/agnat/node_mdns) by David Siegel.

We thank all authors and contributors. The code remains under the MIT license with its original copyright.
