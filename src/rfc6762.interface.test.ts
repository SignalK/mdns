import { describe, it, afterEach, beforeEach, vi } from 'vitest'
import * as dgram from 'node:dgram'
import { syncBuiltinESMExports } from 'node:module'
import dgramDefault from 'node:dgram'
import { expect } from 'chai'
import sinon from 'sinon'
import sinonChai from 'sinon-chai'
import * as chai from 'chai'

import { Packet } from './Packet.js'
import { ARecord, AAAARecord, NSECRecord } from './ResourceRecord.js'
import { RType } from './constants.js'
import { NetworkInterface } from './NetworkInterface.js'
import { Platform } from './Platform.js'
import { networkWatcher } from './NetworkWatcher.js'
import { running, query, q, response } from './rfc.harness.js'
import * as Fake from './test-mocks.js'

chai.use(sinonChai)
vi.useFakeTimers()

const ADDRESSES = {
  eth0: [
    { address: '192.168.0.10', family: 'IPv4', netmask: '255.255.255.0', internal: false },
    { address: 'fe80::10', family: 'IPv6', internal: false, scopeid: 2 }
  ]
}

describe('RFC 6762 sockets and addresses (11, 15.1, 22)', () => {
  beforeEach(() => {
    sinon.stub(Platform, 'getNetworkInterfaces').returns(<any>ADDRESSES)
  })
  afterEach(() => {
    networkWatcher
      .listeners('change')
      .forEach((listener) => networkWatcher.unsubscribe(listener as () => void))
    sinon.restore()
  })

  function sockets() {
    const v4 = Fake.Socket()
    v4.address.returns(<any>{ family: 'IPv4' })
    v4.bind.callsFake(<any>(() => v4.emit('listening')))
    const v6 = Fake.Socket()
    v6.address.returns(<any>{ family: 'IPv6' })
    v6.bind.callsFake(<any>(() => v6.emit('listening')))

    class WithSockets extends NetworkInterface {
      protected createSocket(type: dgram.SocketType): dgram.Socket {
        return type === 'udp4' ? v4 : v6
      }
    }
    return { v4, v6, intf: new WithSockets() }
  }

  it('[rfc6762-5.2-p10-r1] [rfc6762-6-p12-r1] [rfc6762-6-p13-r1] [rfc6762-22-p1-r1] binds both sockets to UDP port 5353, so it sends from it and listens on it', async () => {
    const { v4, v6, intf } = sockets()
    await intf.bind()

    expect(v4.bind).to.have.been.calledWithMatch({ port: 5353 })
    expect(v6.bind).to.have.been.calledWithMatch({ port: 5353 })
    intf.stop()
  })

  it('[rfc6762-5.2-p10-r2] [rfc6762-22-p2-r1] [rfc6762-22-p3-r1] joins the link-local group 224.0.0.251 and FF02::FB', async () => {
    const { v4, v6, intf } = sockets()
    await intf.bind()

    expect(v4.addMembership).to.have.been.calledWith('224.0.0.251')
    expect(v6.addMembership).to.have.been.calledWith('FF02::FB')
    intf.stop()
  })

  it.fails(
    '[rfc6762-11-p1-r1] sets the IP TTL of everything it sends to 255, multicast and unicast, on IPv4 and IPv6',
    async () => {
      const { v4, v6, intf } = sockets()
      await intf.bind()

      for (const socket of [v4, v6]) {
        expect(socket.setTTL, 'unicast').to.have.been.calledWith(255)
        expect(socket.setMulticastTTL, 'multicast').to.have.been.calledWith(255)
      }
      intf.stop()
    }
  )

  it('[rfc6762-15.1-p1-r1] opens its sockets so that other implementations on the host can share the port', () => {
    const create = sinon.spy(dgramDefault, 'createSocket')
    syncBuiltinESMExports()

    try {
      class Open extends NetworkInterface {
        open(type: dgram.SocketType) {
          return this.createSocket(type)
        }
      }
      const socket = new Open().open('udp4')
      socket.close()

      expect(create).to.have.been.calledWithMatch({ type: 'udp4', reuseAddr: true })
    } finally {
      create.restore()
      syncBuiltinESMExports()
    }
  })
})

describe('RFC 6762 11 packets from other networks', () => {
  afterEach(() => sinon.restore())

  async function bound() {
    sinon.stub(Platform, 'getNetworkInterfaces').returns(<any>{
      eth0: [{ address: '192.168.0.10', netmask: '255.255.255.0', family: 'IPv4', internal: false }]
    })
    const socket = Fake.Socket()
    socket.address.returns(<any>{})

    class Named extends NetworkInterface {
      protected createSocket(type: dgram.SocketType): dgram.Socket {
        if (type === 'udp6') throw new Error('no IPv6 in this test')
        return socket
      }
    }

    const intf = new Named('eth0', '192.168.0.10')
    const promise = (intf as any)._bindSocket()
    socket.emit('listening')
    await promise
    return intf
  }

  // Node cannot tell whether a packet was sent to the group or to this host (no
  // IP_PKTINFO), so a named interface judges by the source address alone (review F-07).
  it.fails(
    '[rfc6762-11-p4-r1] takes a response sent to the multicast group as coming from the local link, whatever its source address',
    async () => {
      const intf = await bound()
      const seen: Packet[] = []
      intf.on('answer', (packet: Packet) => seen.push(packet))
      const from = (address: string) => {
        const buf = response([new ARecord({ name: 'x.local.', address })]).toBuffer()
        intf._onMessage(buf, { address, port: 5353, family: 'IPv4', size: buf.length })
      }

      from('192.168.0.20') // its own network
      expect(seen, 'control: a host on the subnet').to.have.lengthOf(1)

      // a device with a factory-set address outside the subnet, answering to the group
      from('172.16.9.9')
      expect(seen).to.have.lengthOf(2)
    }
  )

  it.todo(
    '[rfc6762-6-p16-r1] ignores a unicast response that does not answer a recent QU question of its own'
  )
})

describe('RFC 6762 6.2, 14 and 20 addresses and interfaces', () => {
  afterEach(() => {
    sinon.restore()
    vi.clearAllTimers()
  })

  const GLOBAL = {
    address: '2001:db8::10',
    netmask: 'ffff:ffff:ffff:ffff::',
    family: 'IPv6',
    internal: false
  }

  it('[rfc6762-6.2-p2-r1] [rfc6762-20-p2-r1] puts the address records of the other family in the additional section', async () => {
    const s = await running({}, true, [GLOBAL])
    const sent = await s.ask(query([q('boat.local.', RType.A)]))
    const additionals = sent.flatMap(({ packet }) => packet.additionals)

    expect(
      additionals.some((r) => r instanceof AAAARecord && r.address === GLOBAL.address)
    ).to.equal(true)
    s.stop()
  })

  it('[rfc6762-6.2-p1-r1] [rfc6762-6.2-p1-r2] [rfc6762-14-p4-r1] gives all the addresses of the interface it answers on, and no others', async () => {
    const s = await running({}, true, [GLOBAL])
    const sent = await s.ask(query([q('boat.local.', RType.ANY)]))
    const records = sent.flatMap(({ packet }) => [...packet.answers, ...packet.additionals])

    const addresses = records
      .filter((r) => r instanceof ARecord || r instanceof AAAARecord)
      .map((r) => (r as ARecord).address)
    expect(addresses).to.have.members(['192.168.0.10', GLOBAL.address])
    s.stop()
  })

  it('[rfc6762-6.2-p3-r1] adds an NSEC for the address family it has none of', async () => {
    const s = await running()
    const sent = await s.ask(query([q('boat.local.', RType.A)]))
    const records = sent.flatMap(({ packet }) => [...packet.answers, ...packet.additionals])

    const nsec = records.find((r) => r instanceof NSECRecord) as NSECRecord
    expect(nsec.existing).to.eql([RType.A])
    s.stop()
  })
})
