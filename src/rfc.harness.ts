/* eslint-disable @typescript-eslint/no-explicit-any */
import sinon from 'sinon'
import { vi } from 'vitest'

import { Advertisement, AdvertisementOptions } from './Advertisement.js'
import { NetworkInterface } from './NetworkInterface.js'
import { Packet } from './Packet.js'
import { Platform } from './Platform.js'
import { QueryRecord } from './QueryRecord.js'
import { ResourceRecord } from './ResourceRecord.js'

/** Test helpers shared by the RFC conformance tests (`src/rfc*.test.ts`). */

export const LOCAL = '192.168.0.10'
export const REMOTE = '192.168.0.99'

export interface Sent {
  packet: Packet
  /** The bytes as sent; parsing `packet` loses some header bits */
  raw: Buffer
  port: number
  address: string
  /** Date.now() when it was sent (fake timers: the fake clock) */
  at: number
}

/**
 * A real NetworkInterface on one IPv4 network (192.168.0.0/24) whose socket
 * records what is sent. Multicast sent through it comes back to it as it does
 * on a real socket (from this host's own address), unless `loopback` is false.
 * Call `restore()` afterwards.
 */
export function wire(loopback = true, extra: object[] = [], stubNetwork = true) {
  if (stubNetwork)
    sinon.stub(Platform, 'getNetworkInterfaces').returns(<any>{
      eth0: [
        {
          address: LOCAL,
          netmask: '255.255.255.0',
          family: 'IPv4',
          mac: '00:00:00:00:00:01',
          internal: false,
          cidr: `${LOCAL}/24`
        },
        ...extra
      ]
    })

  const intf = new NetworkInterface()
  const sent: Sent[] = []

  const socket = {
    removeAllListeners: () => socket,
    close: () => undefined,
    addMembership: () => undefined,
    address: () => ({ family: 'IPv4', address: '0.0.0.0', port: 5353 }),
    send(
      buf: Buffer,
      _offset: number,
      _length: number,
      port: number,
      address: string,
      callback: (err: Error | null) => void
    ) {
      sent.push({
        packet: new Packet(buf, { address: LOCAL, port: 5353 }),
        raw: Buffer.from(buf),
        port,
        address,
        at: Date.now()
      })
      const toGroup = address === '224.0.0.251' || address.toLowerCase() === 'ff02::fb'
      if (loopback && toGroup && port === 5353) {
        const origin = { address: LOCAL, port: 5353, family: 'IPv4' as const, size: buf.length }
        setImmediate(() => intf._onMessage(buf, origin))
      }
      callback(null)
    }
  }

  ;(intf as any)._sockets = [socket]
  ;(intf as any)._isBound = true

  /** Hands a packet to the interface as if `from` had sent it. */
  const receive = (packet: Packet, from = REMOTE, port = 5353) => {
    const buf = packet.toBuffer()
    intf._onMessage(buf, { address: from, port, family: 'IPv4', size: buf.length })
  }

  return {
    intf,
    sent,
    receive,
    restore: () => sinon.restore(),
    /** What went to the multicast group, as packets */
    multicast: () => sent.filter((s) => s.port === 5353 && s.address === '224.0.0.251'),
    unicast: () => sent.filter((s) => s.address !== '224.0.0.251')
  }
}

/** An Advertisement that runs on the given interface only. */
export function advertise(
  intf: NetworkInterface,
  type: string,
  port: number,
  options: AdvertisementOptions = {}
) {
  class TestAdvertisement extends Advertisement {
    protected resolveNetworkInterface() {
      return intf
    }
    protected perInterface() {
      return false
    }
  }
  return new TestAdvertisement(type, port, options)
}

export function query(
  questions: QueryRecord[],
  options: { known?: ResourceRecord[]; truncated?: boolean; authorities?: ResourceRecord[] } = {}
) {
  const packet = new Packet()
  packet.setQuestions(questions)
  if (options.known) packet.setAnswers(options.known)
  if (options.authorities) packet.setAuthorities(options.authorities)
  if (options.truncated) packet.header.TC = 1
  return packet
}

export function response(answers: ResourceRecord[], additionals: ResourceRecord[] = []) {
  const packet = new Packet()
  packet.setResponseBit()
  packet.setAnswers(answers)
  packet.setAdditionals(additionals)
  return packet
}

/**
 * The fixture most responder tests use: `boat.local.` with the address
 * 192.168.0.10, and the service `Inst._http._tcp.local.` (port 8080, TXT a=b)
 * on it, probed and announced, on an interface that records what it sends.
 */
export async function running(
  options: AdvertisementOptions = {},
  loopback = true,
  extraAddresses: object[] = []
) {
  const net = wire(loopback, extraAddresses)
  const ad = advertise(net.intf, '_http._tcp', 8080, {
    name: 'Inst',
    host: 'boat',
    txt: { a: 'b' },
    ...options
  })
  ad.start()
  await vi.advanceTimersByTimeAsync(10_000)
  net.sent.length = 0

  return {
    ...net,
    ad,
    /** Hands a query to the interface, lets `ms` pass, and returns what was sent meanwhile */
    async ask(packet: Packet, ms = 1100, from = REMOTE, port = 5353) {
      net.sent.length = 0
      net.receive(packet, from, port)
      await vi.advanceTimersByTimeAsync(ms)
      return [...net.sent]
    },
    stop() {
      ad.stop(true)
      vi.clearAllTimers()
      net.restore()
    }
  }
}

export const q = (name: string, qtype = 255, extra: Partial<QueryRecord> = {}) =>
  new QueryRecord({ name, qtype, ...extra })
