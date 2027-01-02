import { describe, it, afterEach, vi } from 'vitest'
import { expect } from 'chai'
import sinon from 'sinon'

import { wire, advertise, response, query, q, LOCAL } from './rfc.harness.js'
import { ARecord, NSECRecord, SRVRecord } from './ResourceRecord.js'
import { RType } from './constants.js'
import { Packet } from './Packet.js'
import { sleep } from './sleep.js'

vi.useFakeTimers()

// A host that has just started: nothing has been sent yet
function starting(options = {}, loopback = true) {
  const net = wire(loopback)
  const ad = advertise(net.intf, '_http._tcp', 8080, {
    name: 'Inst',
    host: 'boat',
    txt: { a: 'b' },
    ...options
  })
  const renamed: string[] = []
  ad.on('hostRenamed', (name: string) => renamed.push(name))
  ad.on('instanceRenamed', (name: string) => renamed.push(name))
  const errors: Error[] = []
  ad.on('error', (err: Error) => errors.push(err))
  ad.start()

  const probes = (name = 'boat.local.') =>
    net.sent.filter(({ packet }) => packet.isProbe() && packet.questions[0].name === name)
  const announcements = (name = 'boat.local.') =>
    net.sent.filter(
      ({ packet }) => packet.isAnswer() && packet.answers.some((r) => r.name === name)
    )

  return {
    ...net,
    ad,
    renamed,
    errors,
    probes,
    announcements,
    stop() {
      ad.stop(true)
      vi.clearAllTimers()
      net.restore()
    }
  }
}

type Started = ReturnType<typeof starting>

const aRecord = (address: string, name = 'boat.local.') => new ARecord({ name, address, ttl: 120 })

describe('RFC 6762 8 and 9 probing, announcing and conflicts', () => {
  let s: Started

  afterEach(() => {
    sinon.restore()
    s?.stop()
  })

  describe('8.1 probing', () => {
    it('[rfc6762-8-p2-r1] [rfc6762-8.1-p1-r1] [rfc6762-2-p9-r1] probes for its unique names first, then announces them', async () => {
      s = starting()
      await vi.advanceTimersByTimeAsync(10_000)

      for (const name of ['boat.local.', 'Inst._http._tcp.local.']) {
        const probes = s.probes(name)
        const announcements = s.announcements(name)

        expect(probes.length, `probes for ${name}`).to.be.greaterThan(0)
        expect(announcements.length, `announcements for ${name}`).to.be.greaterThan(0)
        expect(probes[probes.length - 1].at).to.be.lessThan(announcements[0].at)
      }
    })

    it('[rfc6762-8.1-p1-r2] probes with the name and class IN and the type ANY', async () => {
      s = starting()
      await vi.advanceTimersByTimeAsync(10_000)

      const probes = [...s.probes('boat.local.'), ...s.probes('Inst._http._tcp.local.')]
      expect(probes.length).to.be.greaterThan(0)
      probes.forEach(({ packet }) => {
        expect(packet.questions).to.have.lengthOf(1)
        expect(packet.questions[0].qtype).to.equal(RType.ANY)
        expect(packet.questions[0].qclass).to.equal(1)
      })
    })

    it('[rfc6762-8.1-p3-r1] waits 0 to 250 ms before the first probe', async () => {
      for (const [r, earliest, latest] of [
        [0, 0, 120],
        [0.999, 240, 260]
      ]) {
        sinon.stub(Math, 'random').returns(r)
        s = starting()
        const t0 = Date.now()
        await vi.advanceTimersByTimeAsync(2000)

        const first = s.probes()[0].at - t0
        expect(first).to.be.within(earliest, latest)

        s.stop()
      }
    })

    it('[rfc6762-8.1-p4-r1] sends three probes 250 ms apart and announces 250 ms after the third', async () => {
      s = starting()
      await vi.advanceTimersByTimeAsync(10_000)

      const probes = s.probes()
      expect(probes).to.have.lengthOf(3)
      expect(probes[1].at - probes[0].at).to.be.within(250, 260)
      expect(probes[2].at - probes[1].at).to.be.within(250, 260)
      expect(s.announcements()[0].at - probes[2].at).to.be.within(250, 260)
    })

    it('[rfc6762-8.2-p2-r1] [rfc6762-8.2-p3-r1] puts all proposed records of the name in the authority section of one probe', async () => {
      s = starting()
      await vi.advanceTimersByTimeAsync(10_000)

      const [host] = s.probes('boat.local.')
      expect(host.packet.questions).to.have.lengthOf(1)
      expect(host.packet.authorities.map((r) => r.rrtype)).to.have.members([RType.A, RType.NSEC])
      expect(host.packet.authorities.every((r) => r.name === 'boat.local.')).to.equal(true)

      const [service] = s.probes('Inst._http._tcp.local.')
      expect(service.packet.questions).to.have.lengthOf(1)
      expect(service.packet.authorities.map((r) => r.rrtype)).to.have.members([
        RType.SRV,
        RType.TXT,
        RType.NSEC
      ])
    })

    it('[rfc6762-8.1-p5-r1] does not take a conflicting record in its cache for a conflict', async () => {
      s = starting()
      // heard before: it sits in the cache while the host probes
      s.receive(response([aRecord('192.168.0.77')]))
      expect(s.intf.cache.size).to.be.greaterThan(0)
      await vi.advanceTimersByTimeAsync(10_000)

      expect(s.probes().length).to.be.greaterThan(0)
      expect(s.renamed).to.not.include('boat-2.local.')
      expect(s.announcements().length).to.be.greaterThan(0)
    })

    // Deliberate deviation (SHOULD): unicast replies would come to port 5353,
    // shared with Avahi or Bonjour, which may take them. This pins the choice.
    it('[rfc6762-8.1-p7-r1] sends its probe questions as ordinary QM questions, never QU', async () => {
      s = starting()
      await vi.advanceTimersByTimeAsync(10_000)

      expect(s.probes().length).to.be.greaterThan(0)
      s.probes().forEach(({ packet }) =>
        packet.questions.forEach((x) => expect(x.QU).to.equal(false))
      )
    })

    it('[rfc6762-8.1-p8-r1] defers to a host that answers during probing, and takes a new name', async () => {
      sinon.stub(Math, 'random').returns(0.5)
      s = starting()
      await vi.advanceTimersByTimeAsync(300) // after the first probe (125 ms) and the second (375 ms)? before it ends
      s.receive(response([aRecord('192.168.0.77')]))
      await vi.advanceTimersByTimeAsync(10_000)

      expect(s.renamed).to.include('boat-2.local.')
      expect(s.probes('boat-2.local.').length).to.be.greaterThan(0)
    })

    it.fails(
      '[rfc6762-8.1-p8-r2] ignores an apparent conflict that arrives before its first probe',
      async () => {
        sinon.stub(Math, 'random').returns(0.999) // first probe after about 250 ms
        s = starting()
        await vi.advanceTimersByTimeAsync(50)
        expect(s.probes()).to.have.lengthOf(0)
        s.receive(response([aRecord('192.168.0.77')]))
        await vi.advanceTimersByTimeAsync(10_000)

        expect(s.renamed).to.not.include('boat-2.local.')
      }
    )

    it.fails(
      '[rfc6762-8.1-p8-r3] takes any answer with the probed name for a conflict, whatever its type',
      async () => {
        // the probe asks for ANY: another host owning the name for AAAA only is a conflict too
        sinon.stub(Math, 'random').returns(0.5)
        s = starting()
        await vi.advanceTimersByTimeAsync(300)
        s.receive(
          response([
            new (await import('./ResourceRecord.js')).AAAARecord({
              name: 'boat.local.',
              address: 'fe80::1',
              ttl: 120
            })
          ])
        )
        await vi.advanceTimersByTimeAsync(10_000)

        expect(s.renamed).to.include('boat-2.local.')
      }
    )

    it('[rfc6762-8.1-p9-r1] [rfc6762-9-p14-r1] waits at least five seconds between probes after fifteen conflicts in ten seconds', async () => {
      sinon.stub(Math, 'random').returns(0)
      s = starting()

      // every probe is answered at once by a host that owns the name
      s.intf.on('probe', (packet: Packet) => {
        if (!packet.isLocal()) return
        const name = packet.questions[0].name
        s.receive(response([aRecord('192.168.0.77', name)]))
      })

      await vi.advanceTimersByTimeAsync(60_000)
      expect(
        s.errors.map((e) => e.message),
        'it reports that it cannot find a name'
      ).to.include('Could not probe within 1 min')

      const times = s.sent.filter(({ packet }) => packet.isProbe()).map(({ at }) => at)
      expect(times.length).to.be.greaterThan(16)
      // once it has been answered 15 times, the gaps never get smaller than 5 s
      const gaps = times.slice(15).map((t, i) => t - times.slice(14)[i])
      expect(gaps.length).to.be.greaterThan(0)
      gaps.forEach((gap) => expect(gap).to.be.at.least(5000))
    })
  })

  describe('8.2 simultaneous probe tiebreaking', () => {
    const otherProbe = (address: string) =>
      query([q('boat.local.', RType.ANY)], {
        authorities: [
          aRecord(address),
          new NSECRecord({ name: 'boat.local.', existing: [RType.A], ttl: 120 })
        ]
      })

    it('[rfc6762-8.2-p4-r1] [rfc6762-8.2-p5-r1] [rfc6762-8.2-p7-r1] gives way to a probe with later data, compared as unsigned bytes', async () => {
      sinon.stub(Math, 'random').returns(0.5)
      s = starting()
      await vi.advanceTimersByTimeAsync(300)
      // 192.168.0.200 is later than 192.168.0.10 only as an unsigned byte
      s.receive(otherProbe('192.168.0.200'), '192.168.0.60')

      const before = s.probes().length
      await vi.advanceTimersByTimeAsync(900)
      expect(s.probes().length, 'it holds back for a second').to.equal(before)

      await vi.advanceTimersByTimeAsync(10_000)
      expect(s.probes().length, 'then it probes again').to.be.greaterThan(before)
      expect(s.renamed).to.eql([])
    })

    it('[rfc6762-8.2-p4-r2] ignores a probe with earlier data and goes on', async () => {
      sinon.stub(Math, 'random').returns(0.5)
      s = starting()
      await vi.advanceTimersByTimeAsync(300)
      s.receive(otherProbe('192.168.0.2'), '192.168.0.60')
      await vi.advanceTimersByTimeAsync(10_000)

      expect(s.probes()).to.have.lengthOf(3)
      expect(s.announcements().length).to.be.greaterThan(0)
    })

    it('[rfc6762-8.2.1-p3-r2] sees no conflict when another host probes for the very same records', async () => {
      sinon.stub(Math, 'random').returns(0.5)
      s = starting()
      await vi.advanceTimersByTimeAsync(300)
      s.receive(otherProbe(LOCAL), '192.168.0.60')
      await vi.advanceTimersByTimeAsync(10_000)

      expect(s.probes()).to.have.lengthOf(3)
      expect(s.renamed).to.eql([])
    })
  })

  describe('8.3 announcing', () => {
    it('[rfc6762-8.3-p1-r1] [rfc6762-10.2-p2-r1] announces all its records, the unique ones with the cache-flush bit', async () => {
      s = starting()
      await vi.advanceTimersByTimeAsync(10_000)

      const host = s.announcements()[0].packet
      expect(host.answers.map((r) => r.rrtype)).to.have.members([RType.A, RType.NSEC])
      expect(host.answers.every((r) => r.isUnique)).to.equal(true)

      const service = s.announcements('Inst._http._tcp.local.')[0].packet
      const byType = (type: number) => service.answers.filter((r) => r.rrtype === type)
      expect(byType(RType.SRV).every((r) => r.isUnique)).to.equal(true)
      expect(byType(RType.TXT).every((r) => r.isUnique)).to.equal(true)
      expect(byType(RType.PTR).length).to.be.greaterThan(0)
      expect(
        byType(RType.PTR).some((r) => r.isUnique),
        'PTR is shared'
      ).to.equal(false)
    })

    it('[rfc6762-8.3-p4-r1] sends at least two announcements, a second apart', async () => {
      s = starting()
      await vi.advanceTimersByTimeAsync(10_000)

      const times = s.announcements().map(({ at }) => at)
      expect(times.length).to.be.at.least(2)
      expect(times[1] - times[0]).to.be.at.least(1000)
    })

    it('[rfc6762-8.3-p4-r2] spaces further announcements at least twice as far apart, and sends at most eight', async () => {
      s = starting()
      await vi.advanceTimersByTimeAsync(60_000)

      const times = s.announcements().map(({ at }) => at)
      expect(times.length).to.be.at.most(8)
      for (let i = 2; i < times.length; i++) {
        expect(times[i] - times[i - 1]).to.be.at.least(2 * (times[i - 1] - times[i - 2]))
      }
    })

    it('[rfc6762-8.3-p5-r1] [rfc6762-8.3-p5-r2] announces nothing further, and nothing periodically, while nothing changed', async () => {
      s = starting()
      await vi.advanceTimersByTimeAsync(20_000)
      const count = s.announcements().length
      expect(count).to.be.greaterThan(0)

      await vi.advanceTimersByTimeAsync(3 * 3600_000)
      expect(s.announcements()).to.have.lengthOf(count)
    })

    it('[rfc6762-8.3-p6-r1] [rfc6762-9-p3-r1] [rfc6762-9-p5-r1] goes back to probing when a response conflicts with a record of it', async () => {
      s = starting()
      await vi.advanceTimersByTimeAsync(10_000)
      const probes = s.probes().length

      s.receive(response([aRecord('192.168.0.77')]))
      await vi.advanceTimersByTimeAsync(2000)

      expect(s.probes().length).to.be.greaterThan(probes)
    })

    // another host that defends `boat.local.` against every probe of this one
    const defend = (net: Started) =>
      net.intf.on('probe', (packet: Packet) => {
        if (packet.isLocal() && packet.questions[0].name === 'boat.local.') {
          net.receive(response([aRecord('192.168.0.77')]))
        }
      })

    it('[rfc6762-9-p4-r1] [rfc6762-3-p2-r1] [rfc6762-3-p2-r2] stops using a name the other host defends and takes a new one', async () => {
      sinon.stub(Math, 'random').returns(0.5)
      s = starting()
      await vi.advanceTimersByTimeAsync(10_000)

      defend(s)
      s.receive(response([aRecord('192.168.0.77')]))
      const since = Date.now()
      await vi.advanceTimersByTimeAsync(10_000)

      expect(s.renamed).to.include('boat-2.local.')
      const later = s.sent.filter(({ at }) => at > since)
      expect(
        later.some(
          ({ packet }) =>
            packet.isAnswer() && packet.answers.some((r) => r.name === 'boat.local.' && r.ttl > 0)
        ),
        'no announcement of the old name after the conflict'
      ).to.equal(false)
    })

    // The probe must not take our own announcement of the service, which comes
    // back over the loopback, for another host having verified the records.
    it('[rfc6762-9-p8-r1] probes the new name after a rename', async () => {
      sinon.stub(Math, 'random').returns(0.5)
      s = starting()
      await vi.advanceTimersByTimeAsync(10_000)

      defend(s)
      s.receive(response([aRecord('192.168.0.77')]))
      await vi.advanceTimersByTimeAsync(10_000)

      expect(s.probes('boat-2.local.').length).to.be.greaterThan(0)
    })

    it('[rfc6762-9-p8-r1] announces the new host name after a rename', async () => {
      sinon.stub(Math, 'random').returns(0.5)
      s = starting()
      await vi.advanceTimersByTimeAsync(10_000)

      defend(s)
      s.receive(response([aRecord('192.168.0.77')]))
      await vi.advanceTimersByTimeAsync(10_000)

      expect(s.announcements('boat-2.local.').length).to.be.greaterThan(0)
      // the service follows, and only after the host name was announced
      const srv = s.sent.findIndex(({ packet }) =>
        packet.answers.some((r) => (r as SRVRecord).target === 'boat-2.local.')
      )
      expect(srv).to.be.greaterThan(s.sent.indexOf(s.announcements('boat-2.local.')[0]))
    })

    it('keeps the service silent while the new host name is probed', async () => {
      sinon.stub(Math, 'random').returns(0.5)
      s = starting()
      await vi.advanceTimersByTimeAsync(10_000)

      defend(s)
      s.receive(response([aRecord('192.168.0.77')]))
      s.sent.length = 0
      await vi.advanceTimersByTimeAsync(300) // probing boat-2.local.
      expect(s.renamed).to.include('boat-2.local.')
      s.receive(query([q('_http._tcp.local.', RType.PTR)]))
      s.ad.updateTXT({ a: 'later' })
      await vi.advanceTimersByTimeAsync(150)

      expect(s.sent.filter(({ packet }) => packet.isAnswer())).to.have.lengthOf(0)

      await vi.advanceTimersByTimeAsync(10_000)
      const records = s.sent
        .filter(({ packet }) => packet.isAnswer())
        .flatMap(({ packet }) => packet.answers)
      const srv = records.filter((r) => r.rrtype === RType.SRV) as SRVRecord[]
      const txt = records.filter((r) => r.rrtype === RType.TXT) as any[]

      expect(srv.length).to.be.greaterThan(0)
      expect(srv.map((r) => r.target)).to.not.include('boat.local.')
      expect(txt.at(-1).txt.a).to.equal('later')
    })

    it('[rfc6762-9-p7-r1] renames a service instance as "Name (2)"', async () => {
      sinon.stub(Math, 'random').returns(0.5)
      s = starting()
      await vi.advanceTimersByTimeAsync(10_000)

      const other = new SRVRecord({
        name: 'Inst._http._tcp.local.',
        target: 'other.local.',
        port: 1,
        ttl: 120
      })
      s.intf.on('probe', (packet: Packet) => {
        if (packet.isLocal() && packet.questions[0].name === 'Inst._http._tcp.local.')
          s.receive(response([other]))
      })
      s.receive(response([other]))
      await vi.advanceTimersByTimeAsync(10_000)

      expect(s.renamed).to.include('Inst (2)')
    })
  })

  describe('8.4 updating', () => {
    it('[rfc6762-8.4-p1-r1] announces a changed TXT record at least twice, a second apart', async () => {
      s = starting()
      await vi.advanceTimersByTimeAsync(10_000)
      s.sent.length = 0

      s.ad.updateTXT({ a: 'changed' })
      await vi.advanceTimersByTimeAsync(10_000)

      const updates = s.sent.filter(({ packet }) =>
        packet.answers.some((r) => r.rrtype === RType.TXT && (r as any).txt.a === 'changed')
      )
      expect(updates.length).to.be.at.least(2)
      expect(updates[1].at - updates[0].at).to.be.at.least(1000)
    })

    it('[rfc6762-8.4-p2-r2] announces a changed unique record without a goodbye for the old data', async () => {
      s = starting()
      await vi.advanceTimersByTimeAsync(10_000)
      s.sent.length = 0

      s.ad.updateTXT({ a: 'changed' })
      await vi.advanceTimersByTimeAsync(10_000)

      const goodbyes = s.sent.flatMap(({ packet }) => packet.answers).filter((r) => r.ttl === 0)
      expect(goodbyes).to.have.lengthOf(0)
      const [first] = s.sent.filter(({ packet }) =>
        packet.answers.some((r) => r.rrtype === RType.TXT)
      )
      expect(first.packet.answers.find((r) => r.rrtype === RType.TXT)!.isUnique).to.equal(true)
    })

    it.todo('[rfc6762-8.4-p3-r1] does not update its records more than ten times a minute')
  })

  describe('10.1 goodbye packets', () => {
    it('[rfc6762-10.1-p1-r1] sends goodbye packets with a TTL of zero when it stops cleanly', async () => {
      s = starting()
      await vi.advanceTimersByTimeAsync(10_000)
      s.sent.length = 0

      s.ad.stop()
      await vi.advanceTimersByTimeAsync(5000)

      const goodbyes = s.sent.flatMap(({ packet }) => packet.answers).filter((r) => r.ttl === 0)
      const names = goodbyes.map((r) => `${r.rrtype} ${r.name}`)
      expect(names).to.include(`${RType.PTR} _http._tcp.local.`)
      expect(names).to.include(`${RType.SRV} Inst._http._tcp.local.`)
      expect(names).to.include(`${RType.A} boat.local.`)
    })
  })

  describe('10 TTLs', () => {
    it('[rfc6762-10-p1-r1] [rfc6762-10-p2-r1] gives records with a host name 120 s, and the others 75 minutes', async () => {
      s = starting()
      await vi.advanceTimersByTimeAsync(10_000)

      const all = s.sent.flatMap(({ packet }) => packet.answers)
      const ttl = (type: number) => [
        ...new Set(all.filter((r) => r.rrtype === type).map((r) => r.ttl))
      ]
      expect(ttl(RType.A)).to.eql([120])
      expect(ttl(RType.SRV)).to.eql([120])
      expect(ttl(RType.PTR)).to.eql([4500])
      expect(ttl(RType.TXT)).to.eql([4500])
    })
  })

  it('[rfc6762-6.1-p14-r1] gives the NSEC of its host name the TTL of its address record', async () => {
    s = starting()
    await vi.advanceTimersByTimeAsync(10_000)

    const records = s.announcements()[0].packet.answers
    const ttl = (type: number) => records.find((r) => r.rrtype === type)!.ttl
    expect(ttl(RType.NSEC)).to.equal(ttl(RType.A))
  })

  describe('5, 8.1 and 10.2 verifying before answering', () => {
    const answers = () => s.sent.filter(({ packet }) => packet.isAnswer())

    it('[rfc6762-5-p2-r1] queries for its unique names and answers nothing until it has verified them', async () => {
      s = starting()
      await vi.advanceTimersByTimeAsync(300)
      expect(s.probes().length, 'probing').to.be.greaterThan(0)

      s.receive(query([q('boat.local.', RType.A)]))
      s.receive(query([q('_http._tcp.local.', RType.PTR)]))
      await vi.advanceTimersByTimeAsync(150)

      expect(answers()).to.have.lengthOf(0)
    })

    it('[rfc6762-8.1-p6-r1] defends a name against a probe at once, without a random delay', async () => {
      sinon.stub(Math, 'random').returns(0.999)
      s = starting()
      await vi.advanceTimersByTimeAsync(10_000)
      s.sent.length = 0

      s.receive(
        query([q('boat.local.', RType.ANY)], { authorities: [aRecord('192.168.0.77')] }),
        '192.168.0.77'
      )
      await vi.advanceTimersByTimeAsync(1)

      expect(
        answers()
          .flatMap(({ packet }) => packet.answers)
          .map((r) => r.name)
      ).to.include('boat.local.')
    })

    it('[rfc6762-10.2-p1-r1] probes its unique records again after waking from sleep, before announcing them', async () => {
      s = starting()
      await vi.advanceTimersByTimeAsync(10_000)
      s.sent.length = 0

      sleep.emit('wake')
      await vi.advanceTimersByTimeAsync(10_000)

      const probe = s.sent.indexOf(s.probes()[0]!)
      const announcement = s.sent.indexOf(s.announcements()[0]!)
      expect(probe).to.be.at.least(0)
      expect(announcement).to.be.greaterThan(probe)
    })
  })
})
