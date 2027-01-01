import { describe, it, afterEach, vi } from 'vitest'
import { expect } from 'chai'
import sinon from 'sinon'

import { running, wire, response, query, q } from './rfc.harness.js'
import { ExpiringRecordCollection } from './ExpiringRecordCollection.js'
import { Packet } from './Packet.js'
import { Platform } from './Platform.js'
import { ARecord, PTRRecord, SRVRecord, UnknownResourceRecord } from './ResourceRecord.js'
import { RType } from './constants.js'

vi.useFakeTimers()

describe('RFC 6762 5.2 and 10 cache maintenance', () => {
  afterEach(() => {
    sinon.restore()
    vi.clearAllTimers()
  })

  describe('a cached record', () => {
    // 100 s TTL: events at 80 s means 80 % of the lifetime
    function events() {
      const collection = new ExpiringRecordCollection()
      const seen: [string, number][] = []
      const start = Date.now()
      collection.on('reissue', () => seen.push(['reissue', (Date.now() - start) / 1000]))
      collection.on('expired', () => seen.push(['expired', (Date.now() - start) / 1000]))
      collection.add(
        new PTRRecord({ name: '_http._tcp.local.', PTRDName: 'x._http._tcp.local.', ttl: 100 })
      )
      return { collection, seen }
    }

    it('[rfc6762-5.2-p7-r1] [rfc6762-5.2-p8-r1] asks again at 80, 85, 90 and 95 % of its TTL, each with up to 2 % of random variation', async () => {
      for (const random of [0, 0.999]) {
        sinon.stub(Math, 'random').returns(random)
        const { seen } = events()
        await vi.advanceTimersByTimeAsync(101_000)
        sinon.restore()

        const reissues = seen.filter(([name]) => name === 'reissue').map(([, at]) => at)
        expect(reissues).to.have.lengthOf(4)
        ;[80, 85, 90, 95].forEach((percent, i) => {
          expect(reissues[i]).to.be.within(percent, percent + 2.01)
        })
      }
    })

    it('[rfc6762-5.2-p5-r1] [rfc6762-5.2-p7-r3] deletes the record when it reaches 100 % of its lifetime', async () => {
      const { collection, seen } = events()
      await vi.advanceTimersByTimeAsync(101_000)

      expect(seen[seen.length - 1][0]).to.equal('expired')
      expect(seen[seen.length - 1][1]).to.be.within(100, 101)
      expect(collection.size).to.equal(0)
    })
  })

  it('[rfc6762-5.2-p7-r2] does not ask again for a cached record nobody is interested in', async () => {
    const net = wire()
    net.receive(
      response([
        new PTRRecord({ name: '_http._tcp.local.', PTRDName: 'x._http._tcp.local.', ttl: 100 })
      ])
    )
    await vi.advanceTimersByTimeAsync(200_000)

    expect(net.intf.cache.size).to.equal(0) // expired
    expect(net.sent).to.have.lengthOf(0) // and nothing asked for it
    net.restore()
  })

  it('[rfc6762-10.2-p4-r1] [rfc6762-10.2-p5-r1] flushes the records of a unique set that are more than a second old when a record with the cache-flush bit comes', async () => {
    const net = wire()
    const record = (address: string, isUnique: boolean) =>
      new ARecord({ name: 'other.local.', address, ttl: 120, isUnique })

    net.receive(response([record('192.168.0.50', true)]))
    await vi.advanceTimersByTimeAsync(1500)
    net.receive(response([record('192.168.0.51', true)])) // announced again: the first one is stale
    await vi.advanceTimersByTimeAsync(1100)

    expect(
      net.intf.cache.find(q('other.local.', RType.A)).map((r) => (r as ARecord).address)
    ).to.eql(['192.168.0.51'])
    net.restore()
  })

  it('[rfc6762-10.2-p4-r2] keeps the records of the same set that came less than a second before', async () => {
    const net = wire()
    const record = (address: string) =>
      new ARecord({ name: 'other.local.', address, ttl: 120, isUnique: true })

    net.receive(response([record('192.168.0.50')]))
    await vi.advanceTimersByTimeAsync(300)
    net.receive(response([record('192.168.0.51')]))
    await vi.advanceTimersByTimeAsync(2000)

    expect(net.intf.cache.find(q('other.local.', RType.A))).to.have.lengthOf(2)
    net.restore()
  })

  it('[rfc6762-10.1-p3-r1] keeps a record with a TTL of zero for another second, then deletes it', async () => {
    const net = wire()
    const record = (ttl: number) =>
      new ARecord({ name: 'other.local.', address: '192.168.0.50', ttl })
    net.receive(response([record(120)]))
    net.receive(response([record(0)]))

    await vi.advanceTimersByTimeAsync(900)
    expect(
      net.intf.cache.find(q('other.local.', RType.A)),
      'still there after 0.9 s'
    ).to.have.lengthOf(1)
    await vi.advanceTimersByTimeAsync(200)
    expect(net.intf.cache.find(q('other.local.', RType.A)), 'gone after 1.1 s').to.have.lengthOf(0)
    net.restore()
  })

  it.fails('[rfc6762-10.2-p15-r1] does not cache a pseudo record such as OPT', () => {
    const net = wire()
    const opt = new UnknownResourceRecord({ name: 'x.local.', rrtype: 41, rdata: Buffer.alloc(0) })
    net.receive(response([new ARecord({ name: 'x.local.', address: '192.168.0.50' })], [opt]))

    expect(net.intf.cache.find(q('x.local.', 41))).to.have.lengthOf(0)
    net.restore()
  })

  it.fails(
    '[rfc6762-10.3-p1-r1] flushes the records it learned on an interface when the interface changes its network',
    () => {
      const net = wire()
      net.receive(response([new ARecord({ name: 'x.local.', address: '192.168.0.50' })]))
      expect(net.intf.cache.size).to.be.greaterThan(0)

      // the host moves to another network
      sinon.restore()
      sinon.stub(Platform, 'getNetworkInterfaces').returns({
        eth0: [
          {
            address: '10.0.0.10',
            netmask: '255.255.255.0',
            family: 'IPv4',
            mac: '00:00:00:00:00:01',
            internal: false,
            cidr: '10.0.0.10/24'
          }
        ]
      })
      let changed = false
      net.intf.on('networkChange', () => (changed = true))
      net.intf['_onNetworkChange']()
      expect(changed).to.equal(true)

      expect(net.intf.cache.size).to.equal(0)
      net.restore()
    }
  )

  it.todo('[rfc6762-10.4-p5-r1] lets a client report a stale record, and queries for it twice')
  it.todo('[rfc6762-10.4-p6-r1] flushes a reported record after ten seconds without an answer')
})

describe('RFC 6762 6 and 8.2 further responder rules', () => {
  afterEach(() => {
    sinon.restore()
    vi.clearAllTimers()
  })

  it('[rfc6762-10.2-p6-r1] sends every record of a unique set together, with the cache-flush bit', async () => {
    const extra = {
      address: '192.168.0.11',
      netmask: '255.255.255.0',
      family: 'IPv4',
      internal: false
    }
    const s = await running({}, true, [extra])
    const sent = await s.ask(query([q('boat.local.', RType.A)]))

    const answers = sent.flatMap(({ packet }) => packet.answers).filter((r) => r.rrtype === RType.A)
    expect(answers.map((r) => (r as ARecord).address)).to.have.members([
      '192.168.0.10',
      '192.168.0.11'
    ])
    expect(sent).to.have.lengthOf(1)
    expect(answers.every((r) => r.isUnique)).to.equal(true)
    s.stop()
  })

  it('[rfc6762-6.1-p4-r1] may add an NSEC to the additional section of an answer from a unique set', async () => {
    const s = await running()
    const sent = await s.ask(query([q('boat.local.', RType.A)]))

    expect(sent[0].packet.additionals.map((r) => r.rrtype)).to.include(RType.NSEC)
    s.stop()
  })

  it("[rfc6762-6.6-p2-r1] takes another responder's different record of a shared set for no conflict", async () => {
    const s = await running()
    s.receive(
      response([new PTRRecord({ name: '_http._tcp.local.', PTRDName: 'Theirs._http._tcp.local.' })])
    )
    await vi.advanceTimersByTimeAsync(5000)

    expect(s.sent.filter(({ packet }) => packet.isProbe())).to.have.lengthOf(0)
    s.stop()
  })

  it.fails(
    '[rfc6762-6.4-p1-r1] aggregates the answers to two queries that arrive close together into one response',
    async () => {
      const s = await running()
      // both answers are shared records, so both are delayed by about 120 ms
      sinon.stub(Math, 'random').returns(0.999)
      s.sent.length = 0
      s.receive(query([q('_http._tcp.local.', RType.PTR)]), '192.168.0.51')
      await vi.advanceTimersByTimeAsync(30)
      s.receive(query([q('_services._dns-sd._udp.local.', RType.PTR)]), '192.168.0.52')
      await vi.advanceTimersByTimeAsync(2000)

      expect(s.sent.length).to.be.greaterThan(0)
      expect(s.sent).to.have.lengthOf(1)
      const names = s.sent[0].packet.answers.map((r) => r.name)
      expect(names).to.include.members(['_http._tcp.local.', '_services._dns-sd._udp.local.'])
      s.stop()
    }
  )

  describe('8.2 comparing records for the tiebreak', () => {
    it('[rfc6762-8.2-p5-r2] compares the class without the cache-flush bit', () => {
      const a = new ARecord({ name: 'x.local.', address: '10.0.0.1', isUnique: true })
      const b = new ARecord({ name: 'x.local.', address: '10.0.0.1', isUnique: false })

      expect(a.compare(b)).to.equal(0)
    })

    it('[rfc6762-8.2-p6-r1] compares names in the rdata as they are, not as they were compressed', () => {
      const first = new SRVRecord({ name: 'a._http._tcp.local.', target: 'host.local.', port: 80 })
      const second = new SRVRecord({ name: 'b._http._tcp.local.', target: 'host.local.', port: 80 })

      // written in one packet, the target of the second is a pointer to the first
      const packet = new Packet(response([first, second]).toBuffer())
      expect(packet.toBuffer().includes(0xc0)).to.equal(true)

      expect(packet.answers[1].compare(second)).to.equal(0)
      expect(packet.answers[0].compare(packet.answers[1])).to.equal(0)
    })

    it('[rfc6762-8.2-p7-r1] reads rdata bytes as unsigned values, so 200 is later than 10', () => {
      const low = new ARecord({ name: 'x.local.', address: '192.168.0.10' })
      const high = new ARecord({ name: 'x.local.', address: '192.168.0.200' })

      expect(high.compare(low)).to.be.greaterThan(0)
      expect(low.compare(high)).to.be.lessThan(0)
    })
  })
})
