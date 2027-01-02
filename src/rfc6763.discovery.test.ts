import { describe, it, afterEach, beforeEach, vi } from 'vitest'
import { expect } from 'chai'
import sinon from 'sinon'

import { response, running, wire, advertise, query, q } from './rfc.harness.js'
import { Browser } from './Browser.js'
import { NetworkInterface } from './NetworkInterface.js'
import { Packet } from './Packet.js'
import { AAAARecord, ARecord, PTRRecord, SRVRecord, TXTRecord } from './ResourceRecord.js'
import { RType } from './constants.js'
import type { Service } from './Service.js'

vi.useFakeTimers()

type Stack = Awaited<ReturnType<typeof running>>

const answersOf = (sent: { packet: Packet }[]) => sent.flatMap(({ packet }) => packet.answers)
const additionalsOf = (sent: { packet: Packet }[]) =>
  sent.flatMap(({ packet }) => packet.additionals)

describe('RFC 6763 service instances: what is advertised', () => {
  let s: Stack

  afterEach(() => {
    sinon.restore()
    s?.stop()
  })

  describe('with a subtype and an IPv6 address', () => {
    const GLOBAL = {
      address: '2001:db8::10',
      netmask: 'ffff:ffff:ffff:ffff::',
      family: 'IPv6',
      internal: false
    }

    beforeEach(async () => {
      s = await running({ subtypes: ['_printer'] }, true, [GLOBAL])
    })

    it('[rfc6763-4.1-p3-r1] [rfc6763-4.1.2-p1-r1] answers a PTR query for <Service>.<Domain> with the Service Instance Name <Instance>.<Service>.<Domain>', async () => {
      const sent = await s.ask(query([q('_http._tcp.local.', RType.PTR)]))
      const ptrs = answersOf(sent).filter((r) => r instanceof PTRRecord) as PTRRecord[]

      expect(ptrs.map((r) => [r.name, r.PTRDName])).to.eql([
        ['_http._tcp.local.', 'Inst._http._tcp.local.']
      ])
    })

    it('[rfc6763-7-p7-r1] answers a service query whatever the case of the name', async () => {
      const sent = await s.ask(query([q('_HTTP._TCP.LOCAL.', RType.PTR)]))

      expect(answersOf(sent).filter((r) => r.rrtype === RType.PTR)).to.have.lengthOf(1)
    })

    it('[rfc6763-7.1-p9-r1] [rfc6763-7.1-p7-r1] advertises a subtype with a second PTR record that names the same instance', async () => {
      const sub = await s.ask(query([q('_printer._sub._http._tcp.local.', RType.PTR)]))
      const base = await s.ask(query([q('_http._tcp.local.', RType.PTR)]))

      const target = (sent: typeof sub) =>
        (answersOf(sent).find((r) => r.rrtype === RType.PTR) as PTRRecord).PTRDName
      expect(target(sub)).to.equal('Inst._http._tcp.local.')
      expect(target(base)).to.equal('Inst._http._tcp.local.')
      const srvs = [...additionalsOf(sub), ...additionalsOf(base)].filter(
        (r) => r.rrtype === RType.SRV
      )
      expect(new Set(srvs.map((r) => r.name))).to.have.lengthOf(1)
    })

    it('[rfc6763-9-p3-r1] answers a PTR query for _services._dns-sd._udp.<Domain> with the two-label service name and the domain', async () => {
      const sent = await s.ask(query([q('_services._dns-sd._udp.local.', RType.PTR)]))
      const ptrs = answersOf(sent).filter((r) => r instanceof PTRRecord) as PTRRecord[]

      expect(ptrs.map((r) => [r.name, r.PTRDName])).to.eql([
        ['_services._dns-sd._udp.local.', '_http._tcp.local.']
      ])
    })

    it('[rfc6763-12.1-p1-r1] [rfc6763-12-p2-r1] adds the SRV and TXT records and the A and AAAA records of the target to a PTR answer', async () => {
      for (const name of ['_http._tcp.local.', '_printer._sub._http._tcp.local.']) {
        const sent = await s.ask(query([q(name, RType.PTR)]))
        const extra = additionalsOf(sent)

        expect(
          extra.map((r) => r.rrtype),
          name
        ).to.include.members([RType.SRV, RType.TXT, RType.A, RType.AAAA])
        expect(extra.find((r) => r instanceof SRVRecord)!.name).to.equal('Inst._http._tcp.local.')
        expect(extra.find((r) => r instanceof ARecord)!.name).to.equal('boat.local.')
      }
    })

    it('[rfc6763-12.2-p1-r1] adds the A and AAAA records of the target to an SRV answer', async () => {
      const sent = await s.ask(query([q('Inst._http._tcp.local.', RType.SRV)]))

      expect(answersOf(sent).map((r) => r.rrtype)).to.include(RType.SRV)
      expect(additionalsOf(sent).map((r) => r.rrtype)).to.include.members([RType.A, RType.AAAA])
    })

    it('[rfc6763-14-p2-r1] gives the address of the target in an AAAA record as well as an A record', async () => {
      const sent = await s.ask(query([q('boat.local.', RType.AAAA)]))
      const aaaa = answersOf(sent).filter((r) => r instanceof AAAARecord) as AAAARecord[]

      expect(aaaa.map((r) => r.address)).to.eql(['2001:db8::10'])
    })
  })

  it('[rfc6763-6-p2-r1] [rfc6763-6.1-p6-r1] always has a TXT record, and without data it holds a single zero byte, not no strings', async () => {
    s = await running({ txt: {} })
    const sent = await s.ask(query([q('Inst._http._tcp.local.', RType.TXT)]))
    const [txt] = answersOf(sent).filter((r) => r instanceof TXTRecord) as TXTRecord[]
    expect(txt).to.be.instanceOf(TXTRecord)

    const buf = sent[0].packet.toBuffer()
    // type TXT, class IN with cache-flush, then TTL (4 bytes), then rdlength 1 and a zero byte
    const at = buf.indexOf(Buffer.from([0x00, 0x10, 0x80, 0x01]))
    expect(at, 'a TXT record in the packet').to.be.greaterThan(0)
    expect([...buf.subarray(at + 8, at + 11)]).to.eql([0, 1, 0])
  })

  it('[rfc6763-6.4-p9-r1] refuses a TXT record that holds one key twice, in any case', () => {
    const net = wire()
    expect(() => advertise(net.intf, '_http._tcp', 80, { txt: { Key: '1', key: '2' } })).to.throw()
    net.restore()
  })

  it('[rfc6763-6.3-p3-r1] does not repeat the host name or the port in the TXT record', async () => {
    s = await running({ txt: { a: 'b', c: 'd' } })
    const sent = await s.ask(query([q('Inst._http._tcp.local.', RType.TXT)]))
    const [txt] = answersOf(sent).filter((r) => r instanceof TXTRecord) as TXTRecord[]

    expect(Object.keys(txt.txt)).to.eql(['a', 'c'])
  })

  it('[rfc6763-4.1.1-p2-r1] lets the user choose the instance name', async () => {
    s = await running({ name: 'My Printer' })
    const sent = await s.ask(query([q('_http._tcp.local.', RType.PTR)]))

    expect((answersOf(sent)[0] as PTRRecord).PTRDName).to.equal('My Printer._http._tcp.local.')
  })

  it('[rfc6763-4.1.1-p2-r2] works without being given an instance name', async () => {
    const net = wire()
    const ad = advertise(net.intf, '_http._tcp', 8080, { host: 'boat' })
    ad.start()
    await vi.advanceTimersByTimeAsync(10_000)
    const names = net.sent.flatMap(({ packet }) => packet.answers).map((r) => r.name)

    expect(
      names.some((name) => name.endsWith('._http._tcp.local.') && !name.startsWith('_'))
    ).to.equal(true)
    ad.stop(true)
    net.restore()
  })

  it('[rfc6763-4.1.1-p3-r1] [rfc6763-4.3-p1-r1] writes an instance name with dots and spaces as one label', async () => {
    s = await running({ name: 'Dr. Möwe 2' })
    const sent = await s.ask(query([q('_http._tcp.local.', RType.PTR)]))
    const ptr = answersOf(sent)[0] as PTRRecord

    const buf = sent[0].packet.toBuffer()
    const label = Buffer.from('Dr. Möwe 2')
    const at = buf.indexOf(label)
    expect(at).to.be.greaterThan(0)
    expect(buf[at - 1]).to.equal(label.length)
    expect(new Packet(buf).answers[0]).to.have.property('PTRDName', ptr.PTRDName)
  })

  it('[rfc6763-7.2-p6-r1] [rfc6763-7.2-p5-r1] advertises the longest names: a 15 character service name and a 63 byte instance', async () => {
    const net = wire()
    const instance = 'x'.repeat(63)
    const ad = advertise(net.intf, '_abcdefghijklmno._tcp', 80, { name: instance, host: 'boat' })
    ad.start()
    await vi.advanceTimersByTimeAsync(10_000)

    const srv = net.sent
      .flatMap(({ packet }) => packet.answers)
      .filter((r) => r.rrtype === RType.SRV)
    expect(srv.length).to.be.greaterThan(0)
    expect(srv[0].name).to.equal(`${instance}._abcdefghijklmno._tcp.local.`)
    ad.stop(true)
    net.restore()
  })

  it.fails(
    '[rfc6763-4.1.3-p3-r1] writes an instance name as precomposed UTF-8 (NFC) even when it was given decomposed',
    async () => {
      const net = wire()
      const ad = advertise(net.intf, '_http._tcp', 80, { name: 'Cafe\u0301', host: 'boat' })
      ad.start()
      await vi.advanceTimersByTimeAsync(10_000)
      const bytes = net.sent.map(({ packet }) => packet.toBuffer())
      ad.stop(true)
      net.restore()

      expect(bytes.some((buf) => buf.includes(Buffer.from('Caf\u00e9', 'utf8')))).to.equal(true)
    }
  )
})

describe('RFC 6763 browsing and resolving what another host advertises', () => {
  afterEach(() => sinon.restore())

  // One host advertises on one interface; a browser on another interface hears
  // exactly the packets it sent.
  async function browse(options: { drop?: (type: number) => boolean } = {}) {
    const a = wire()
    const ad = advertise(a.intf, '_http._tcp', 8080, {
      name: 'Dr. Inst',
      host: 'boat',
      txt: { a: 'b', flag: true, empty: '' }
    })
    ad.start()
    await vi.advanceTimersByTimeAsync(10_000)
    const heard = a.sent.filter(({ packet }) => packet.isAnswer()).map(({ packet }) => packet)
    ad.stop(true)

    const b = wire(false, [], false)
    class TestBrowser extends Browser {
      protected resolveNetworkInterface(): NetworkInterface {
        return b.intf
      }
    }
    const browser = new TestBrowser('_http._tcp')
    const up: Service[] = []
    browser.on('serviceUp', (service: Service) => up.push(service))
    browser.start()
    await vi.advanceTimersByTimeAsync(300)

    for (const packet of heard) {
      const copy = new Packet(packet.toBuffer())
      const keep = (r: { rrtype: number }) => !options.drop?.(r.rrtype)
      copy.setAnswers(copy.answers.filter(keep))
      copy.setAdditionals(copy.additionals.filter(keep))
      if (copy.answers.length) b.receive(copy)
    }
    await vi.advanceTimersByTimeAsync(3000)

    return {
      up,
      b,
      heard,
      stop: () => {
        browser.stop()
        b.restore()
        vi.clearAllTimers()
      }
    }
  }

  it('[rfc6763-5-p1-r1] [rfc6763-6.3-p2-r1] [rfc6763-4.3-p2-r1] finds an instance by its PTR record and resolves its host, port, addresses and TXT data', async () => {
    const { up, stop } = await browse()

    expect(up).to.have.lengthOf(1)
    expect(up[0]).to.include({
      name: 'Dr. Inst',
      fullname: 'Dr\\. Inst._http._tcp.local.',
      host: 'boat.local.',
      port: 8080
    })
    expect(up[0].addresses).to.eql(['192.168.0.10'])
    expect(up[0].txt).to.eql({ a: 'b', flag: true, empty: null })
    stop()
  })

  it('[rfc6763-12-p5-r1] still resolves without the additional records, by asking for SRV and TXT itself', async () => {
    const { b, up, heard, stop } = await browse({ drop: (type) => type !== RType.PTR })
    const asked = b.sent.flatMap(({ packet }) => packet.questions.map((x) => x.qtype))
    expect(asked).to.include.members([RType.SRV, RType.TXT])
    expect(up).to.have.lengthOf(0)

    // the advertiser answers those questions
    const records = heard.flatMap((p) => [...p.answers, ...p.additionals])
    b.receive(response(records.filter((r) => r.rrtype !== RType.PTR)))
    await vi.advanceTimersByTimeAsync(3000)

    expect(up).to.have.lengthOf(1)
    expect(up[0]).to.include({ host: 'boat.local.', port: 8080 })
    expect(up[0].addresses).to.eql(['192.168.0.10'])
    stop()
  })

  it('[rfc6763-6.1-p9-r1] takes a service with no TXT record as one with an empty TXT record', async () => {
    const { up, stop } = await browse({ drop: (type) => type === RType.TXT })
    await vi.advanceTimersByTimeAsync(10_000)
    stop()

    expect(up).to.have.lengthOf(1)
    expect(up[0].txt).to.eql({})
  })

  it.todo(
    '[rfc6763-5-p3-r1] uses the SRV record with the lowest priority, and picks among equals by weight'
  )
})
