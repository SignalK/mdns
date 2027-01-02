import { describe, it, afterEach, beforeEach, vi } from 'vitest'
import { expect } from 'chai'
import sinon from 'sinon'

import { running, response, query, q, REMOTE } from './rfc.harness.js'
import { Packet } from './Packet.js'
import { ARecord, NSECRecord, PTRRecord } from './ResourceRecord.js'
import { RType } from './constants.js'

vi.useFakeTimers()

type Stack = Awaited<ReturnType<typeof running>>

const types = (packet: Packet, section: 'answers' | 'additionals' = 'answers') =>
  packet[section].map((r) => r.rrtype)

describe('RFC 6762 6 Responding', () => {
  let s: Stack

  beforeEach(async () => {
    s = await running()
  })
  afterEach(() => {
    sinon.restore()
    s.stop()
  })

  it('[rfc6762-6-p1-r1] never puts a record learned from another host in a response', async () => {
    s.receive(
      response([
        new ARecord({ name: 'other.local.', address: '192.168.0.77', ttl: 120 }),
        new PTRRecord({ name: '_http._tcp.local.', PTRDName: 'Theirs._http._tcp.local.' })
      ])
    )
    expect(s.intf.cache.size).to.be.greaterThan(1)

    const sent = await s.ask(query([q('other.local.', RType.A), q('_http._tcp.local.', RType.PTR)]))

    const records = sent.flatMap(({ packet }) => [...packet.answers, ...packet.additionals])
    expect(records.map((r) => r.name)).to.not.include('other.local.')
    expect(
      records.filter((r) => r.rrtype === RType.PTR).map((r) => (r as PTRRecord).PTRDName)
    ).to.not.include('Theirs._http._tcp.local.')
  })

  describe('which records answer a question', () => {
    const answered = async (s: Stack, question: ReturnType<typeof q>) =>
      (await s.ask(query([question]))).flatMap(({ packet }) => packet.answers)

    it('[rfc6762-6-p2-r1] matches on name (ignoring case), type or ANY, and class or ANY', async () => {
      expect((await answered(s, q('boat.local.', RType.A))).map((r) => r.rrtype)).to.eql([RType.A])
      expect(await answered(s, q('BOAT.Local.', RType.A))).to.have.lengthOf(1)

      // qtype ANY: every record of the name
      expect((await answered(s, q('boat.local.', RType.ANY))).map((r) => r.rrtype)).to.have.members(
        [RType.A, RType.NSEC]
      )

      // qclass ANY (255) matches class IN
      expect(await answered(s, q('boat.local.', RType.A, { qclass: 255 }))).to.have.lengthOf(1)

      // another class, another name
      expect(await answered(s, q('_http._tcp.local.', RType.PTR, { qclass: 3 }))).to.have.lengthOf(
        0
      )
      expect(await answered(s, q('boat2.local.', RType.A))).to.have.lengthOf(0)
    })

    it('[rfc6762-6-p3-r1] sends nothing for a name it knows nothing about', async () => {
      const sent = await s.ask(
        query([q('nobody.local.', RType.A), q('_other._tcp.local.', RType.PTR)])
      )
      expect(sent).to.have.lengthOf(0)
    })

    it('[rfc6762-6-p3-r2] [rfc6762-6.1-p3-r1] answers a type its unique name does not have with an NSEC', async () => {
      const sent = await s.ask(query([q('boat.local.', RType.AAAA)]))

      expect(sent).to.have.lengthOf(1)
      const [nsec] = sent[0].packet.answers as NSECRecord[]
      expect(nsec).to.be.instanceOf(NSECRecord)
      expect(nsec.name).to.equal('boat.local.')
      expect(nsec.existing).to.eql([RType.A])
    })

    it('[rfc6762-6-p3-r3] never sends an error code, not even for a shared name nobody has', async () => {
      const sent = [
        ...(await s.ask(query([q('_other._tcp.local.', RType.PTR), q('nobody.local.', RType.A)]))),
        ...(await s.ask(query([q('_http._tcp.local.', RType.PTR)]))),
        ...(await s.ask(query([q('boat.local.', RType.AAAA)])))
      ]

      expect(sent.length).to.be.greaterThan(0)
      expect(sent.every(({ packet }) => packet.header.RCODE === 0)).to.equal(true)
    })

    it('[rfc6762-6.5-p1-r1] answers an ANY query with all of its matching records', async () => {
      const all = await answered(s, q('Inst._http._tcp.local.', RType.ANY))
      expect(all.map((r) => r.rrtype)).to.have.members([RType.SRV, RType.TXT, RType.NSEC])

      const host = await answered(s, q('boat.local.', 255, { qclass: 255 }))
      expect(host.map((r) => r.rrtype)).to.have.members([RType.A, RType.NSEC])
    })

    it('[rfc6762-6.1-p15-r1] only denies records for names it probed for, not for shared ones', async () => {
      // owned (probed with ANY) service name: a type it does not have is denied
      const owned = await s.ask(query([q('Inst._http._tcp.local.', RType.AAAA)]))
      expect(owned.flatMap(({ packet }) => types(packet))).to.eql([RType.NSEC])

      // the shared service type name is not owned: silence, not an NSEC
      const shared = await s.ask(query([q('_http._tcp.local.', RType.TXT)]))
      expect(shared).to.have.lengthOf(0)
    })
  })

  it('[rfc6762-6.3-p1-r1] answers every question it can in a query with several', async () => {
    const sent = await s.ask(
      query([
        q('boat.local.', RType.A),
        q('Inst._http._tcp.local.', RType.SRV),
        q('nobody.local.', RType.A)
      ])
    )
    const answers = sent.flatMap(({ packet }) => packet.answers)

    expect(answers.map((r) => `${r.name} ${r.rrtype}`)).to.include.members([
      `boat.local. ${RType.A}`,
      `Inst._http._tcp.local. ${RType.SRV}`
    ])
    expect(answers.some((r) => r.name === 'nobody.local.')).to.equal(false)
  })

  describe('what a response looks like', () => {
    it('[rfc6762-6-p4-r1] [rfc6762-6-p13-r1] carries no question and goes to port 5353 of the group', async () => {
      const sent = await s.ask(query([q('boat.local.', RType.A), q('_http._tcp.local.', 12)]))

      expect(sent.length).to.be.greaterThan(0)
      sent.forEach(({ packet, port, address }) => {
        expect(packet.isAnswer()).to.equal(true)
        expect(packet.questions).to.have.lengthOf(0)
        expect(port).to.equal(5353)
        expect(address).to.equal('224.0.0.251')
      })
    })

    it('[rfc6762-6-p4-r2] ignores a question inside a response it receives', async () => {
      const packet = response([new ARecord({ name: 'other.local.', address: '192.168.0.77' })])
      packet.setQuestions([q('boat.local.', RType.A)])

      const sent = await s.ask(packet)
      expect(sent).to.have.lengthOf(0)
    })

    it('[rfc6762-6-p15-r1] answers an ordinary multicast query by multicast, never by unicast', async () => {
      await s.ask(query([q('boat.local.', RType.A), q('_http._tcp.local.', 12)]))
      expect(s.sent.length).to.be.greaterThan(0)
      expect(s.unicast()).to.have.lengthOf(0)
    })

    it('[rfc6762-6-p12-r2] ignores a response that comes from another source port', async () => {
      const before = s.intf.cache.size
      const answers: Packet[] = []
      s.intf.on('answer', (packet: Packet) => answers.push(packet))

      s.receive(
        response([new ARecord({ name: 'other.local.', address: '192.168.0.77' })]),
        REMOTE,
        5000
      )

      expect(answers).to.have.lengthOf(0)
      expect(s.intf.cache.size).to.equal(before)
    })
  })

  describe('what it answers with', () => {
    it('[rfc6762-6.5-p6-r1] answers an ANY query for a name with every record of that name', async () => {
      const sent = await s.ask(query([q('Inst._http._tcp.local.', RType.ANY)]))

      expect(sent.flatMap(({ packet }) => types(packet)).sort()).to.include.members([
        RType.SRV,
        RType.TXT
      ])
    })

    it('[rfc6762-10.2-p12-r1] never sets the cache-flush bit on a shared record, only on unique ones', async () => {
      const sent = await s.ask(query([q('_http._tcp.local.', RType.PTR)]))
      const records = sent.flatMap(({ packet }) => [...packet.answers, ...packet.additionals])

      expect(records.filter((r) => r.rrtype === RType.PTR).map((r) => r.isUnique)).to.eql([false])
      expect(records.filter((r) => r.rrtype === RType.SRV).map((r) => r.isUnique)).to.eql([true])
      const bytes = sent.map(({ packet }) => packet.toBuffer())
      expect(new Packet(bytes[0]).answers[0].isUnique).to.equal(false)
    })
  })

  describe('when it answers', () => {
    it('[rfc6762-6-p7-r1] answers within 10 ms when the answer is unique and nobody else could', async () => {
      const sent = await s.ask(query([q('boat.local.', RType.A)]), 10)
      expect(sent).to.have.lengthOf(1)
    })

    it('[rfc6762-6-p10-r1] delays an answer from a shared set by 20 to 120 ms', async () => {
      const random = sinon.stub(Math, 'random')

      for (const [r, earliest, latest] of [
        [0, 20, 21],
        [0.999, 119, 121]
      ]) {
        random.returns(r)
        s.sent.length = 0
        // from different hosts, so the second is no duplicate of the first
        s.receive(query([q('_http._tcp.local.', RType.PTR)]), `192.168.0.${50 + earliest}`)

        await vi.advanceTimersByTimeAsync(earliest - 1)
        expect(s.sent, `nothing before ${earliest - 1} ms`).to.have.lengthOf(0)
        await vi.advanceTimersByTimeAsync(latest - earliest + 1)
        expect(s.sent, `sent by ${latest} ms`).to.have.lengthOf(1)

        await vi.advanceTimersByTimeAsync(2000) // let the one-second rule pass
      }
    })

    // both answers are unique, but another host may answer the other question
    const both = (extra = {}) => [
      q('boat.local.', RType.A, extra),
      q('Inst._http._tcp.local.', RType.SRV, extra)
    ]

    it('[rfc6762-6.3-p2-r1] delays the answers to a query with several questions by 20 to 120 ms', async () => {
      // the first draw is the delay; a second one would send a response early
      sinon.stub(Math, 'random').returns(0).onFirstCall().returns(0.999)

      expect(await s.ask(query(both()), 118)).to.have.lengthOf(0)
      await vi.advanceTimersByTimeAsync(3)
      expect(s.sent, 'one from each responder').to.have.lengthOf(2)
    })

    it('delays unicast answers to such a query alike', async () => {
      await s.ask(query(both()), 2000) // multicast once, so QU is answered by unicast
      sinon.stub(Math, 'random').returns(0).onFirstCall().returns(0.999)

      expect(await s.ask(query(both({ QU: true })), 118)).to.have.lengthOf(0)
      await vi.advanceTimersByTimeAsync(3)
      expect(s.sent.map(({ address }) => address)).to.eql([REMOTE, REMOTE])
    })

    it('adds no delay to the wait for the rest of a truncated query', async () => {
      sinon.stub(Math, 'random').returns(0.999)
      const sent = await s.ask(query(both(), { truncated: true }), 505)

      expect(sent).to.have.lengthOf(2)
    })
  })
})
