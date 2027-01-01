import { describe, it, afterEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { expect } from 'chai'
import sinon from 'sinon'

import { wire, response } from './rfc.harness.js'
import { Query } from './Query.js'
import { PTRRecord } from './ResourceRecord.js'
import { RType } from './constants.js'
import { QueryRecord } from './QueryRecord.js'
import { Packet } from './Packet.js'
import { sleep } from './sleep.js'

vi.useFakeTimers()

type Wire = ReturnType<typeof wire>

const ptr = (name: string, ttl = 4500) =>
  new PTRRecord({ name: '_http._tcp.local.', PTRDName: `${name}._http._tcp.local.`, ttl })

describe('RFC 6762 5 and 7.1 to 7.3 querying', () => {
  let net: Wire
  let query: Query

  function ask(questions = [{ name: '_http._tcp.local.', qtype: RType.PTR }], loopback = true) {
    net = wire(loopback)
    query = new Query(net.intf, new EventEmitter()).add(questions).start()
    return query
  }
  const queries = () => net.sent.filter(({ packet }) => packet.isQuery())

  afterEach(() => {
    query?.stop()
    vi.clearAllTimers()
    sinon.restore()
  })

  it('[rfc6762-3-p4-r1] [rfc6762-4-p2-r1] [rfc6762-4-p3-r1] sends queries for .local and the link-local reverse domains to the multicast group, port 5353', async () => {
    for (const name of [
      'printer.local.',
      '1.0.254.169.in-addr.arpa.',
      '1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.8.e.f.ip6.arpa.'
    ]) {
      ask([{ name, qtype: RType.PTR }])
      await vi.advanceTimersByTimeAsync(200)

      expect(queries().length, name).to.be.greaterThan(0)
      queries().forEach(({ address, port }) => {
        expect(address).to.equal('224.0.0.251')
        expect(port).to.equal(5353)
      })
      query.stop()
      net.restore()
    }
  })

  it('[rfc6762-5.3-p2-r1] puts several questions in one query', async () => {
    ask([
      { name: '_http._tcp.local.', qtype: RType.PTR },
      { name: 'boat.local.', qtype: RType.A }
    ])
    await vi.advanceTimersByTimeAsync(200)

    expect(queries()[0].packet.questions.map((x) => x.name)).to.eql([
      '_http._tcp.local.',
      'boat.local.'
    ])
  })

  describe('5.2 continuous querying', () => {
    it('[rfc6762-5.2-p4-r2] waits 20 to 120 ms before the first query', async () => {
      for (const [r, at] of [
        [0, 20],
        [0.98, 118]
      ]) {
        sinon.stub(Math, 'random').returns(r)
        ask()
        await vi.advanceTimersByTimeAsync(at - 1)
        expect(queries(), `none before ${at - 1} ms`).to.have.lengthOf(0)
        await vi.advanceTimersByTimeAsync(2)
        expect(queries(), `one by ${at + 1} ms`).to.have.lengthOf(1)
        query.stop()
        net.restore()
      }
    })

    it('[rfc6762-5.2-p3-r1] [rfc6762-5.2-p3-r2] sends its first two queries at least a second apart, and every interval at least twice the last', async () => {
      ask()
      await vi.advanceTimersByTimeAsync(2 * 3600_000)

      const times = queries().map(({ at }) => at)
      const gaps = times.slice(1).map((t, i) => t - times[i])
      expect(gaps[0]).to.be.at.least(1000)
      for (let i = 1; i < gaps.length; i++) {
        // up to the cap of 5.2-p4-r1
        if (gaps[i - 1] < 3600_000) {
          expect(gaps[i]).to.be.at.least(Math.min(2 * gaps[i - 1], 3600_000))
        }
      }
    })

    it('[rfc6762-5.2-p4-r1] settles at one query per hour', async () => {
      ask()
      await vi.advanceTimersByTimeAsync(10 * 3600_000)

      const times = queries().map(({ at }) => at)
      const gaps = times.slice(1).map((t, i) => t - times[i])
      expect(Math.max(...gaps)).to.equal(3600_000)
      expect(gaps.slice(-3)).to.eql([3600_000, 3600_000, 3600_000])
    })

    it('[rfc6762-5.2-p3-r3] sends the answers it knows in later queries (known-answer suppression)', async () => {
      ask()
      await vi.advanceTimersByTimeAsync(300)
      net.receive(response([ptr('Printer A'), ptr('Printer B')]))
      await vi.advanceTimersByTimeAsync(10_000)

      const [first, second] = queries().map(({ packet }) => packet)
      expect(first.answers).to.have.lengthOf(0)
      expect(second.answers.map((r) => (r as PTRRecord).PTRDName)).to.have.members([
        'Printer A._http._tcp.local.',
        'Printer B._http._tcp.local.'
      ])
    })

    it('[rfc6762-7.1-p5-r1] leaves a known answer out once less than half of its TTL is left', async () => {
      ask()
      await vi.advanceTimersByTimeAsync(300)
      net.receive(response([ptr('Printer A', 100)]))
      await vi.advanceTimersByTimeAsync(40_000)
      expect(queries().slice(-1)[0].packet.answers, 'at 40 s of 100 s').to.have.lengthOf(1)

      await vi.advanceTimersByTimeAsync(20_000) // 60 s: less than half is left
      await vi.advanceTimersByTimeAsync(40_000)
      expect(queries().slice(-1)[0].packet.answers, 'after 60 s').to.have.lengthOf(0)
    })

    it('[rfc6762-5.2-p9-r1] stops asking for a record once a unique answer for it has come', async () => {
      ask([{ name: 'boat.local.', qtype: RType.A }])
      await vi.advanceTimersByTimeAsync(300)
      const before = queries().length
      const A = (await import('./ResourceRecord.js')).ARecord
      net.receive(response([new A({ name: 'boat.local.', address: '192.168.0.50', ttl: 120 })]))
      await vi.advanceTimersByTimeAsync(3600_000)

      expect(queries()).to.have.lengthOf(before)
    })

    it('[rfc6762-5.4-p5-r1] [rfc6762-5.4-p5-r2] asks every question as a normal multicast question, never QU', async () => {
      ask()
      await vi.advanceTimersByTimeAsync(60_000)
      query.add({ name: 'later.local.', qtype: RType.A })
      await vi.advanceTimersByTimeAsync(120_000)

      expect(queries().length).to.be.greaterThan(3)
      const names = queries().flatMap(({ packet }) => packet.questions.map((x) => x.name))
      expect(names).to.include('later.local.')
      queries().forEach(({ packet }) =>
        packet.questions.forEach((x) => expect(x.QU).to.equal(false))
      )
    })

    // Deliberate deviation (SHOULD): unicast replies would come to port 5353,
    // shared with Avahi or Bonjour, which may take them. This pins the choice.
    it('[rfc6762-5.4-p4-r1] asks its first questions after a wake from sleep as ordinary QM questions, never QU', async () => {
      ask()
      await vi.advanceTimersByTimeAsync(5000)
      net.sent.length = 0

      sleep.emit('wake')
      await vi.advanceTimersByTimeAsync(300)

      expect(queries().length).to.be.greaterThan(0)
      expect(queries()[0].packet.questions.every((x) => !x.QU)).to.equal(true)
    })
  })

  describe('7.3 duplicate question suppression', () => {
    it('[rfc6762-7.3-p1-r1] does not send a question another host asked meanwhile, when its known answers are the same', async () => {
      sinon.stub(Math, 'random').returns(0.9)
      ask()

      // another host asks the same QM question 50 ms in, before this one is sent (at 110 ms)
      await vi.advanceTimersByTimeAsync(50)
      const other = new Packet()
      other.setQuestions([new QueryRecord({ name: '_http._tcp.local.', qtype: RType.PTR })])
      net.receive(other, '192.168.0.60')
      await vi.advanceTimersByTimeAsync(200)

      expect(queries()).to.have.lengthOf(0)
    })
  })
})
