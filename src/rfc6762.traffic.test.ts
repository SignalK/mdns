import { describe, it, afterEach, beforeEach, vi } from 'vitest'
import { expect } from 'chai'
import sinon from 'sinon'

import { running, response, query, q, REMOTE, LOCAL } from './rfc.harness.js'
import { ARecord, PTRRecord, SRVRecord, TXTRecord } from './ResourceRecord.js'
import { RType } from './constants.js'

vi.useFakeTimers()

type Stack = Awaited<ReturnType<typeof running>>

const boatA = (ttl: number) => new ARecord({ name: 'boat.local.', address: LOCAL, ttl })
const ptr = (ttl: number) =>
  new PTRRecord({ name: '_http._tcp.local.', PTRDName: 'Inst._http._tcp.local.', ttl })

describe('RFC 6762 5.4, 6.6, 6.7, 7 traffic', () => {
  let s: Stack

  beforeEach(async () => {
    s = await running()
  })
  afterEach(() => {
    sinon.restore()
    s.stop()
  })

  describe('5.4 questions asking for a unicast response', () => {
    const qu = (name: string, qtype: number) => q(name, qtype, { QU: true })

    it('[rfc6762-5.4-p6-r1] answers a QU question by unicast when it multicast the record recently', async () => {
      // the announcements were sent within the last quarter of the TTL (30 s of 120 s)
      const sent = await s.ask(query([qu('boat.local.', RType.A)]), 100)

      expect(sent).to.have.lengthOf(1)
      expect(sent[0].address).to.equal(REMOTE)
      expect(sent[0].port).to.equal(5353)
    })

    it('[rfc6762-5.4-p6-r2] answers a QU question by multicast when it did not multicast the record within a quarter of its TTL', async () => {
      await vi.advanceTimersByTimeAsync(40_000)
      const sent = await s.ask(query([qu('boat.local.', RType.A)]), 100)

      expect(sent).to.have.lengthOf(1)
      expect(sent[0].address).to.equal('224.0.0.251')
    })

    it('[rfc6762-5.4-p7-r1] gives a unicast reply the same cache-flush bits and delay as a multicast one', async () => {
      const random = sinon.stub(Math, 'random').returns(0.5) // 70 ms for a shared record
      const sent = await s.ask(query([qu('_http._tcp.local.', RType.PTR)]), 69)
      expect(sent, 'delayed like a multicast answer').to.have.lengthOf(0)
      random.restore()
      await vi.advanceTimersByTimeAsync(5)

      const [reply] = s.sent
      expect(reply.address).to.equal(REMOTE)
      const flush = (type: number, list = [...reply.packet.answers, ...reply.packet.additionals]) =>
        list.filter((r) => r.rrtype === type).map((r) => r.isUnique)
      expect(flush(RType.PTR), 'shared: no cache-flush').to.eql([false])
      expect(flush(RType.SRV), 'unique: cache-flush').to.eql([true])
    })
  })

  describe('6.6 cooperating responders', () => {
    it('[rfc6762-6.6-p3-r1] treats a different address for its unique name as a conflict, and probes', async () => {
      s.receive(response([new ARecord({ name: 'boat.local.', address: '192.168.0.77', ttl: 120 })]))
      await vi.advanceTimersByTimeAsync(1000)

      const probes = s.sent.filter(({ packet }) => packet.isProbe())
      expect(probes.length).to.be.greaterThan(0)
      expect(probes[0].packet.questions[0].name).to.equal('boat.local.')
    })

    it('[rfc6762-6.6-p5-r1] takes no action for its own record with a TTL of at least half', async () => {
      const sent = await s.ask(response([boatA(100)]).setAdditionals([]), 2000)
      expect(sent).to.have.lengthOf(0)
    })

    it('[rfc6762-6.6-p6-r1] announces a record another responder sent with a TTL below half of its own', async () => {
      const sent = await s.ask(response([boatA(30)]), 2000)

      expect(
        sent.some(({ packet }) => packet.answers.some((r) => r.rrtype === RType.A && r.ttl === 120))
      ).to.equal(true)
    })
  })

  describe('6.6 correcting a short TTL', () => {
    const corrections = (sent: Stack['sent']) =>
      sent.filter(({ packet }) => packet.answers.some((r) => r.rrtype === RType.A && r.ttl === 120))

    it('[rfc6762-6.6-p6-r1] corrects a TTL that arrives right after it sent the record, once the second has passed', async () => {
      s.sent.length = 0
      s.receive(query([q('boat.local.', RType.A)]))
      await vi.advanceTimersByTimeAsync(30)
      s.receive(response([boatA(30)]))
      await vi.advanceTimersByTimeAsync(2000)

      const [answer, correction, ...more] = corrections(s.sent)
      expect(more).to.have.lengthOf(0)
      expect(correction!.at - answer!.at).to.be.at.least(1000)
    })

    it('[rfc6762-6.6-p6-r1] announces only the record that was given the short TTL', async () => {
      const sent = await s.ask(response([boatA(30)]), 2000)

      expect(sent.flatMap(({ packet }) => packet.answers).map((r) => r.rrtype)).to.eql([RType.A])
    })

    it('[rfc6762-6.6-p6-r1] corrects a short TTL given by another responder on this machine', async () => {
      const sent = await s.ask(response([boatA(30)]), 2000, LOCAL)

      expect(corrections(sent)).to.have.lengthOf(1)
    })
  })

  describe('10.1 rescuing a record after a goodbye', () => {
    // the goodbye arrives 30 ms after we sent the record ourselves, and caches
    // delete it one second after the goodbye
    it('[rfc6762-10.1-p3-r2] sends its record again within a second of a goodbye for it, even if just sent', async () => {
      s.sent.length = 0
      s.receive(query([q('boat.local.', RType.A)]))
      await vi.advanceTimersByTimeAsync(30)
      const goodbye = Date.now()
      s.receive(response([boatA(0)]))
      await vi.advanceTimersByTimeAsync(1000)

      const [answer, rescue, ...more] = s.sent.filter(({ packet }) =>
        packet.answers.some((r) => r.rrtype === RType.A && r.ttl === 120)
      )
      expect(more).to.have.lengthOf(0)
      expect(rescue!.at - answer!.at).to.be.at.least(1000)
      expect(rescue!.at - goodbye).to.be.below(1000)
    })
  })

  describe('6.7 legacy unicast responses', () => {
    const legacyQuery = () => {
      const packet = query([
        q('_http._tcp.local.', RType.PTR),
        q('Inst._http._tcp.local.', RType.SRV)
      ])
      packet.header.ID = 0x1234
      return packet
    }

    it('[rfc6762-6.7-p1-r1] answers a query from another source port by unicast to that address and port', async () => {
      const sent = await s.ask(legacyQuery(), 1100, REMOTE, 41234)

      expect(sent.length).to.be.greaterThan(0)
      sent.forEach(({ address, port }) => {
        expect(address).to.equal(REMOTE)
        expect(port).to.equal(41234)
      })
    })

    it('[rfc6762-6.7-p1-r2] [rfc6762-18.1-p5-r1] repeats the query ID and the question', async () => {
      const [reply] = await s.ask(legacyQuery(), 1100, REMOTE, 41234)

      expect(reply.packet.header.ID).to.equal(0x1234)
      expect(reply.packet.questions.map((x) => `${x.name} ${x.qtype}`)).to.eql([
        `_http._tcp.local. ${RType.PTR}`,
        `Inst._http._tcp.local. ${RType.SRV}`
      ])
    })

    it('[rfc6762-6.7-p1-r3] [rfc6762-10.2-p10-r1] leaves the cache-flush bit out of every record', async () => {
      const sent = await s.ask(legacyQuery(), 1100, REMOTE, 41234)
      const records = sent.flatMap(({ packet }) => [...packet.answers, ...packet.additionals])

      expect(records.some((r) => r.rrtype === RType.SRV)).to.equal(true)
      expect(records.filter((r) => r.isUnique)).to.eql([])
    })

    it('[rfc6762-6.7-p2-r1] gives every record a TTL of at most ten seconds', async () => {
      const sent = await s.ask(legacyQuery(), 1100, REMOTE, 41234)
      const records = sent.flatMap(({ packet }) => [...packet.answers, ...packet.additionals])

      expect(records.length).to.be.greaterThan(0)
      expect(Math.max(...records.map((r) => r.ttl))).to.be.at.most(10)
    })

    it('[rfc6762-18.14-p10-r1] does not compress the target of an SRV record in a legacy unicast reply', async () => {
      const sent = await s.ask(legacyQuery(), 1100, REMOTE, 41234)
      const srv = sent.flatMap(({ packet }) => packet.answers).find((r) => r.rrtype === RType.SRV)
      expect(srv).to.be.instanceOf(SRVRecord)

      // the SRV rdata ends with the target "boat.local." written in full (no 0xC0 pointer)
      const buf = sent[0].raw
      const target = Buffer.from('\x04boat\x05local\x00', 'latin1')
      const rdata = buf.indexOf(Buffer.from([0x1f, 0x90])) // port 8080 in the SRV rdata
      expect(buf.subarray(rdata + 2, rdata + 2 + target.length).equals(target)).to.equal(true)
    })
  })

  describe('7.1 known-answer suppression', () => {
    it('[rfc6762-7.1-p4-r1] does not answer when the answer is known with more than half its TTL', async () => {
      const sent = await s.ask(query([q('boat.local.', RType.A)], { known: [boatA(61)] }))
      expect(sent).to.have.lengthOf(0)
    })

    it('[rfc6762-7.1-p4-r3] does not answer when the answer is known with exactly half its TTL', async () => {
      const sent = await s.ask(query([q('boat.local.', RType.A)], { known: [boatA(60)] }))
      expect(sent).to.have.lengthOf(0)
    })

    it('[rfc6762-7.1-p4-r2] answers when the known answer has less than half its TTL left', async () => {
      const sent = await s.ask(query([q('boat.local.', RType.A)], { known: [boatA(59)] }))
      expect(sent).to.have.lengthOf(1)
    })

    it('[rfc6762-7.1-p6-r1] does not cache the records in the known-answer section of a query', async () => {
      const before = s.intf.cache.size
      const known = new ARecord({ name: 'other.local.', address: '192.168.0.77', ttl: 120 })
      await s.ask(query([q('other.local.', RType.A)], { known: [known] }))

      expect(s.intf.cache.size).to.equal(before)
    })
  })

  describe('7.2 multipacket known-answer suppression', () => {
    const truncated = () => query([q('_http._tcp.local.', RType.PTR)], { truncated: true })
    const continuation = (known = [ptr(4500)], truncatedAgain = false) => {
      const packet = query([], { known, truncated: truncatedAgain })
      return packet
    }

    it('[rfc6762-7.2-p2-r1] [rfc6762-6-p11-r1] [rfc6762-18.5-p1-r1] does not answer a truncated query before 400 ms have passed', async () => {
      sinon.stub(Math, 'random').returns(0)
      s.receive(truncated())

      await vi.advanceTimersByTimeAsync(399)
      expect(s.sent).to.have.lengthOf(0)
      await vi.advanceTimersByTimeAsync(1000)
      expect(s.sent).to.have.lengthOf(1)
    })

    it('[rfc6762-7.2-p2-r2] [rfc6762-6-p11-r2] has answered a truncated query by 500 ms', async () => {
      // 400-500 ms replace the 20-120 ms delay of a shared answer
      sinon.stub(Math, 'random').returns(0.999)
      s.receive(truncated())

      await vi.advanceTimersByTimeAsync(501)
      expect(s.sent).to.have.lengthOf(1)
    })

    it('answers a truncated QU question by 500 ms too', async () => {
      // multicast once, so that QU is answered by unicast
      await s.ask(query([q('_http._tcp.local.', RType.PTR)]), 2000)
      s.sent.length = 0
      sinon.stub(Math, 'random').returns(0.999)
      s.receive(query([q('_http._tcp.local.', RType.PTR, { QU: true })], { truncated: true }))

      await vi.advanceTimersByTimeAsync(501)
      expect(s.sent.map(({ address }) => address)).to.eql([REMOTE])
    })

    it('keeps the delay of a shared answer when the wait was cut short', async () => {
      sinon.stub(Math, 'random').returns(0.999)
      s.receive(truncated())
      await vi.advanceTimersByTimeAsync(10)
      s.receive(continuation([]))
      await vi.advanceTimersByTimeAsync(10)
      // a new query from the same host, so the truncated one is answered early
      s.receive(query([q('boat.local.', RType.AAAA)]))

      await vi.advanceTimersByTimeAsync(100) // 120 < the delay of 119.9 from now
      expect(s.sent.flatMap(({ packet }) => packet.answers).map((r) => r.rrtype)).to.not.include(
        RType.PTR
      )
      await vi.advanceTimersByTimeAsync(30)
      expect(s.sent.flatMap(({ packet }) => packet.answers).map((r) => r.rrtype)).to.include(
        RType.PTR
      )
    })

    it('[rfc6762-7.2-p3-r1] drops the answers a following packet lists as known', async () => {
      s.receive(truncated())
      await vi.advanceTimersByTimeAsync(100)
      s.receive(continuation())
      await vi.advanceTimersByTimeAsync(1000)

      expect(s.sent).to.have.lengthOf(0)
    })

    it('[rfc6762-7.2-p4-r1] waits another 400 to 500 ms after a following packet that is truncated too', async () => {
      sinon.stub(Math, 'random').returns(0.999)
      s.receive(truncated())
      await vi.advanceTimersByTimeAsync(300)
      s.receive(continuation([], true))
      await vi.advanceTimersByTimeAsync(399) // 300 + 399 < 300 + 400

      expect(s.sent).to.have.lengthOf(0)
      await vi.advanceTimersByTimeAsync(102) // 300 + 500
      expect(s.sent).to.have.lengthOf(1)
    })

    it('answers after 2 s even if truncated packets keep coming', async () => {
      sinon.stub(Math, 'random').returns(0.999)
      s.receive(truncated())

      for (let passed = 300; passed < 2000; passed += 300) {
        await vi.advanceTimersByTimeAsync(300)
        s.receive(continuation([], true))
      }
      expect(s.sent).to.have.lengthOf(0)

      // the limit cut the last wait short, so the usual delay applies: 120 ms
      await vi.advanceTimersByTimeAsync(322)
      expect(s.sent).to.have.lengthOf(1)
    })
  })

  describe('7.4 duplicate answer suppression', () => {
    it('[rfc6762-7.4-p1-r1] does not send an answer another host multicast meanwhile', async () => {
      sinon.stub(Math, 'random').returns(0.9)
      s.receive(query([q('_http._tcp.local.', RType.PTR)]))
      await vi.advanceTimersByTimeAsync(50)
      s.receive(response([ptr(4500)]), '192.168.0.60')
      await vi.advanceTimersByTimeAsync(1000)

      expect(
        s.sent.flatMap(({ packet }) => packet.answers).filter((r) => r.rrtype === RType.PTR)
      ).to.have.lengthOf(0)
    })

    it('[rfc6762-7.4-p1-r2] still sends its answer when the other host gave it a lower TTL', async () => {
      sinon.stub(Math, 'random').returns(0.9)
      s.receive(query([q('_http._tcp.local.', RType.PTR)]))
      await vi.advanceTimersByTimeAsync(50)
      // above half of ours, so it is not announced again (section 6.6)
      s.receive(response([ptr(3000)]), '192.168.0.60')
      await vi.advanceTimersByTimeAsync(1000)

      expect(
        s.sent.flatMap(({ packet }) => packet.answers).filter((r) => r.rrtype === RType.PTR)
      ).to.have.lengthOf(1)
    })
  })

  describe('6 limits on how often a record is sent', () => {
    it('[rfc6762-6-p17-r1] multicasts a record at most once a second on an interface', async () => {
      // the unique A record, asked for by two hosts 200 ms apart
      s.receive(query([q('boat.local.', RType.A)]), '192.168.0.51')
      await vi.advanceTimersByTimeAsync(200)
      s.receive(query([q('boat.local.', RType.A)]), '192.168.0.52')
      await vi.advanceTimersByTimeAsync(700)

      const sends = s.sent.filter(({ packet }) => packet.answers.some((r) => r.rrtype === RType.A))
      expect(sends).to.have.lengthOf(1)

      // a second later it answers again
      await vi.advanceTimersByTimeAsync(400)
      s.receive(query([q('boat.local.', RType.A)]), '192.168.0.53')
      await vi.advanceTimersByTimeAsync(100)
      expect(
        s.sent.filter(({ packet }) => packet.answers.some((r) => r.rrtype === RType.A))
      ).to.have.lengthOf(2)
    })

    it('[rfc6762-6-p17-r2] leaves at least 250 ms between multicasts of a record when defending it against a probe, not the full second', async () => {
      s.receive(query([q('boat.local.', RType.A)]), '192.168.0.51')
      await vi.advanceTimersByTimeAsync(10)
      expect(s.sent).to.have.lengthOf(1)

      const probe = query([q('boat.local.', RType.ANY)], {
        authorities: [new ARecord({ name: 'boat.local.', address: '192.168.0.77', ttl: 120 })]
      })
      await vi.advanceTimersByTimeAsync(90)
      s.receive(probe, '192.168.0.77') // 100 ms after the last multicast: too soon
      await vi.advanceTimersByTimeAsync(10)
      expect(s.sent).to.have.lengthOf(1)

      await vi.advanceTimersByTimeAsync(190)
      s.receive(probe, '192.168.0.77')
      await vi.advanceTimersByTimeAsync(10)

      expect(s.sent).to.have.lengthOf(2)
    })
  })

  describe('6 delaying responses', () => {
    it('[rfc6762-6-p5-r1] can hold a response back for 400 to 500 ms', async () => {
      sinon.stub(Math, 'random').returns(0)
      s.receive(query([q('_http._tcp.local.', RType.PTR)], { truncated: true }))

      await vi.advanceTimersByTimeAsync(399)
      expect(s.sent).to.have.lengthOf(0)
      await vi.advanceTimersByTimeAsync(101)
      expect(s.sent).to.have.lengthOf(1)
    })
  })

  describe('17 message size', () => {
    it('[rfc6762-17-p6-r1] keeps every packet below 9000 bytes with its IP and UDP headers', async () => {
      const records = Array.from(
        { length: 40 },
        (_, i) => new TXTRecord({ name: `n${i}.local.`, txt: { a: 'x'.repeat(250) }, ttl: 120 })
      )
      s.sent.length = 0
      s.intf.send(response(records))

      expect(s.sent.flatMap(({ packet }) => packet.answers)).to.have.lengthOf(40)
      s.sent.forEach(({ raw }) => expect(raw.length).to.be.at.most(9000 - 40 - 8))
    })
  })
})
