import { describe, it, afterEach, beforeEach, vi } from 'vitest'
import { expect } from 'chai'
import sinon from 'sinon'
import { EventEmitter } from 'node:events'

import { running, response, query, q, REMOTE } from './rfc.harness.js'
import { BufferWrapper } from './BufferWrapper.js'
import { Packet } from './Packet.js'
import {
  ARecord,
  NSECRecord,
  PTRRecord,
  ResourceRecord,
  SRVRecord,
  TXTRecord,
  UnknownResourceRecord
} from './ResourceRecord.js'
import { QueryRecord } from './QueryRecord.js'
import { RType } from './constants.js'
import { Query } from './Query.js'

vi.useFakeTimers()

type Stack = Awaited<ReturnType<typeof running>>

/** The flags word of a message */
const flags = (buf: Buffer) => buf.readUInt16BE(2)
const withFlags = (packet: Packet, bits: number) => {
  const buf = packet.toBuffer()
  buf.writeUInt16BE(buf.readUInt16BE(2) | bits, 2)
  return buf
}

const QR = 0x8000
const AA = 0x0400
const TC = 0x0200
const RD = 0x0100
const RA = 0x0080
const Z = 0x0040
const AD = 0x0020
const CD = 0x0010

describe('RFC 6762 18 message format', () => {
  let s: Stack

  beforeEach(async () => {
    s = await running()
  })
  afterEach(() => {
    sinon.restore()
    s.stop()
  })

  /** Hands raw bytes to the interface as a packet from another host */
  const receiveRaw = (buf: Buffer) =>
    s.intf._onMessage(buf, { address: REMOTE, port: 5353, family: 'IPv4', size: buf.length })

  const askRaw = async (buf: Buffer, ms = 1100) => {
    s.sent.length = 0
    receiveRaw(buf)
    await vi.advanceTimersByTimeAsync(ms)
    return [...s.sent]
  }

  const hostQuery = () => query([q('boat.local.', RType.A)])

  /** What a Query of this host puts on the wire */
  const ownQueries = async () => {
    s.sent.length = 0
    const asker = new Query(s.intf, new EventEmitter())
      .add({ name: 'x.local.', qtype: RType.A })
      .start()
    await vi.advanceTimersByTimeAsync(200)
    asker.stop()
    const queries = s.sent.filter(({ packet }) => packet.isQuery())
    expect(queries.length).to.be.greaterThan(0)
    return queries
  }

  describe('18.1 ID', () => {
    it('[rfc6762-18.1-p1-r1] [rfc6762-18.1-p4-r2] looks at every response it receives, whatever its ID', () => {
      const packet = response([new ARecord({ name: 'other.local.', address: '192.168.0.77' })])
      packet.header.ID = 0x4242
      const before = s.intf.cache.size

      receiveRaw(packet.toBuffer())

      expect(s.intf.cache.size).to.be.greaterThan(before)
    })

    it('[rfc6762-18.1-p4-r1] [rfc6762-18.1-p3-r1] sends the query ID zero in its responses and its queries', async () => {
      const queries = await ownQueries()
      queries.forEach(({ raw }) => expect(raw.readUInt16BE(0)).to.equal(0))

      await s.ask(hostQuery())
      s.ad.stop()
      await vi.advanceTimersByTimeAsync(5000)
      expect(s.sent.length).to.be.greaterThan(0)
      s.sent.forEach(({ raw }) => expect(raw.readUInt16BE(0)).to.equal(0))
    })

    it('[rfc6762-18.1-p2-r1] may cache the data of any response it receives', () => {
      receiveRaw(
        response([new ARecord({ name: 'other.local.', address: '192.168.0.77' })]).toBuffer()
      )

      expect(
        s.intf.cache.has(new ARecord({ name: 'other.local.', address: '192.168.0.77' }))
      ).to.equal(true)
    })
  })

  describe('18.2 to 18.11 header bits', () => {
    it('[rfc6762-18.2-p1-r1] sends QR 0 in queries and QR 1 in responses', async () => {
      const sent = await s.ask(hostQuery())
      expect(sent.length).to.be.greaterThan(0)
      sent.forEach(({ raw }) => expect(flags(raw) & QR).to.equal(QR))

      const queries = await ownQueries()
      queries.forEach(({ raw }) => expect(flags(raw) & QR).to.equal(0))
    })

    it('[rfc6762-18.3-p1-r1] sends OPCODE 0, and ignores a message with another OPCODE', async () => {
      const sent = await s.ask(hostQuery())
      sent.forEach(({ raw }) => expect(flags(raw) & 0x7800).to.equal(0))

      expect(await askRaw(withFlags(hostQuery(), 1 << 11))).to.have.lengthOf(0)
      expect(await askRaw(hostQuery().toBuffer())).to.have.lengthOf(1)
    })

    it('[rfc6762-18.4-p1-r1] [rfc6762-18.4-p1-r2] sends AA 0 in queries, and ignores AA in a query it receives', async () => {
      const queries = await ownQueries()
      queries.forEach(({ raw }) => expect(flags(raw) & AA).to.equal(0))

      expect(await askRaw(withFlags(hostQuery(), AA))).to.have.lengthOf(1)
    })

    it('[rfc6762-18.4-p2-r1] sends AA 1 in its responses', async () => {
      const sent = await s.ask(hostQuery())
      expect(sent.length).to.be.greaterThan(0)
      sent.forEach(({ raw }) => expect(flags(raw) & AA).to.equal(AA))
    })

    it.fails('[rfc6762-18.4-p2-r2] ignores the AA bit of a response it receives', () => {
      const packet = response([new ARecord({ name: 'other.local.', address: '192.168.0.77' })])
      packet.header.AA = 0
      const before = s.intf.cache.size

      receiveRaw(packet.toBuffer())

      expect(s.intf.cache.size).to.be.greaterThan(before)
    })

    it('[rfc6762-18.5-p2-r1] sends TC 0 in its responses, and ignores TC in a response it receives', async () => {
      const sent = await s.ask(hostQuery())
      sent.forEach(({ raw }) => expect(flags(raw) & TC).to.equal(0))

      const packet = response([new ARecord({ name: 'other.local.', address: '192.168.0.77' })])
      const before = s.intf.cache.size
      receiveRaw(withFlags(packet, TC))
      expect(s.intf.cache.size).to.be.greaterThan(before)
    })

    it('[rfc6762-18.6-p1-r1] [rfc6762-18.7-p1-r1] [rfc6762-18.8-p1-r1] [rfc6762-18.9-p1-r1] [rfc6762-18.10-p1-r1] sends RD, RA, Z, AD and CD as zero, and ignores them when received', async () => {
      const sent = await s.ask(hostQuery())
      expect(sent.length).to.be.greaterThan(0)
      sent.forEach(({ raw }) => expect(flags(raw) & (RD | RA | Z | AD | CD)).to.equal(0))

      const all = await askRaw(withFlags(hostQuery(), RD | RA | Z | AD | CD))
      expect(all).to.have.lengthOf(1)
      expect(flags(all[0].raw) & (RD | RA | Z | AD | CD)).to.equal(0)
    })

    it('[rfc6762-18.11-p1-r1] sends RCODE 0, and ignores a message with another RCODE', async () => {
      const sent = await s.ask(hostQuery())
      sent.forEach(({ raw }) => expect(flags(raw) & 0xf).to.equal(0))

      expect(await askRaw(withFlags(hostQuery(), 3))).to.have.lengthOf(0)
    })
  })

  describe('18.12 and 18.13 the top bit of the class', () => {
    it('[rfc6762-18.12-p1-r1] reads the top bit of a question class as QU, and the rest as the class', () => {
      const packet = query([q('boat.local.', RType.A, { QU: true }), q('x.local.', RType.A)])
      const parsed = new Packet(packet.toBuffer())

      expect(parsed.questions.map((x) => [x.QU, x.qclass])).to.eql([
        [true, 1],
        [false, 1]
      ])
    })

    it('[rfc6762-18.13-p1-r1] [rfc6762-10.2-p14-r1] [rfc6762-22-p7-r1] reads the top bit of a record class as cache-flush, and the rest as the class', () => {
      const flush = new ARecord({ name: 'a.local.', address: '10.0.0.1', isUnique: true })
      const shared = new ARecord({ name: 'b.local.', address: '10.0.0.2', isUnique: false })
      const parsed = new Packet(response([flush, shared]).toBuffer())

      expect(parsed.answers.map((r) => [r.isUnique, r.rrclass])).to.eql([
        [true, 1],
        [false, 1]
      ])
    })
  })

  describe('18.14 name compression', () => {
    const bytes = (packet: Packet) => packet.toBuffer()
    const count = (buf: Buffer, text: string) => buf.toString('latin1').split(text).length - 1

    it('[rfc6762-18.14-p1-r1] [rfc6762-18.14-p2-r1] compresses the names of questions, known answers and authorities', () => {
      const packet = query(
        [q('a._http._tcp.local.', RType.SRV), q('b._http._tcp.local.', RType.SRV)],
        {
          known: [new PTRRecord({ name: '_http._tcp.local.', PTRDName: 'a._http._tcp.local.' })],
          authorities: [new SRVRecord({ name: 'a._http._tcp.local.', target: 'h.local.' })]
        }
      )
      const buf = bytes(packet)

      expect(count(buf, '_http')).to.equal(1) // written once, then pointers to it
      expect(buf.includes(0xc0)).to.equal(true)
      expect(new Packet(buf).questions.map((x) => x.name)).to.eql([
        'a._http._tcp.local.',
        'b._http._tcp.local.'
      ])
    })

    it('[rfc6762-18.14-p3-r1] compresses names in the rdata of PTR, SRV and NSEC records', () => {
      const name = 'Inst._http._tcp.local.'
      const buf = bytes(
        response([
          new PTRRecord({ name: '_http._tcp.local.', PTRDName: name }),
          new SRVRecord({ name, target: 'boat.local.', port: 80 }),
          new NSECRecord({ name, existing: [RType.SRV, RType.TXT] })
        ])
      )

      // "local" is written once for all of them
      expect(count(buf, '\x05local')).to.equal(1)
      const parsed = new Packet(buf)
      expect((parsed.answers[0] as PTRRecord).PTRDName).to.equal(name)
      expect((parsed.answers[1] as SRVRecord).target).to.equal('boat.local.')
    })

    it('[rfc6762-18.14-p5-r1] does not compress names inside the rdata of other types', () => {
      const text = new TXTRecord({ name: 'a.local.', txt: { host: 'a.local.' } })
      const unknown = new UnknownResourceRecord({
        name: 'b.local.',
        rrtype: 99,
        rdata: Buffer.from('\x01a\x05local\x00', 'latin1')
      })
      const buf = bytes(response([text, unknown]))

      // "a.local." in full in both, although the names of the records were written before
      expect(count(buf, '\x01a\x05local\x00')).to.be.at.least(1)
      expect(buf.includes(Buffer.from('host=a.local.'))).to.equal(true)
      expect(
        (new Packet(buf).answers[1] as UnknownResourceRecord).rdata.toString('latin1')
      ).to.equal('\x01a\x05local\x00')
    })

    it('[rfc6762-18.14-p6-r1] [rfc6762-18.14-p7-r1] [rfc6762-18.14-p9-r1] decodes compressed names in questions, record names and the rdata of PTR and SRV', () => {
      const name = 'Inst._http._tcp.local.'
      const packet = new Packet(
        bytes(
          query([q(name, RType.SRV)], {
            known: [
              new PTRRecord({ name: '_http._tcp.local.', PTRDName: name }),
              new SRVRecord({ name, target: 'boat.local.', port: 80 })
            ]
          })
        )
      )

      expect(packet.questions[0].name).to.equal(name)
      expect(packet.answers.map((r) => r.name)).to.eql(['_http._tcp.local.', name])
      expect((packet.answers[0] as PTRRecord).PTRDName).to.equal(name)
      expect((packet.answers[1] as SRVRecord).target).to.equal('boat.local.')
    })
  })

  describe('6.1 NSEC records', () => {
    // The rdata of the NSEC record that follows its record header, as written
    function nsecRdata(record: NSECRecord) {
      const wrapper = new BufferWrapper()
      record.writeTo(wrapper)
      const buf = wrapper.unwrap()
      const nameEnd = buf.indexOf(0) + 1 // owner name without compression: single record
      const rdlength = buf.readUInt16BE(nameEnd + 8)
      return buf.subarray(nameEnd + 10, nameEnd + 10 + rdlength)
    }

    it('[rfc6762-6.1-p5-r1] [rfc6762-6.1-p6-r1] [rfc6762-6.1-p7-r1] [rfc6762-6.1-p8-r1] writes the restricted form: its own name as next name, block 0, a bitmap of 1 to 32 bytes', () => {
      const cases: [number[], number[]][] = [
        [[RType.A], [0x40]],
        [
          [RType.A, RType.AAAA],
          [0x40, 0, 0, 0x08]
        ],
        [[RType.TXT], [0, 0, 0x80]],
        [[RType.SRV], [0, 0, 0, 0, 0x40]]
      ]

      for (const [existing, bitmap] of cases) {
        const rdata = nsecRdata(new NSECRecord({ name: 'a.local.', existing }))
        // the next name is its own name: a two-byte pointer to the record's name at offset 0
        expect([...rdata.subarray(0, 2)], `${existing} next name`).to.eql([0xc0, 0])
        const window = rdata.subarray(2)
        expect(window[0], 'block number').to.equal(0)
        expect(window[1], 'bitmap length').to.be.within(1, 32)
        expect(window[1]).to.equal(window.length - 2)
        expect([...window.subarray(2)]).to.eql(bitmap)
      }
    })

    it('[rfc6762-6.1-p6-r2] writes the next name as a two-byte pointer even behind other records', () => {
      const packet = response([
        new ARecord({ name: 'host.local.', address: '10.0.0.1' }),
        new NSECRecord({ name: 'host.local.', existing: [RType.A] })
      ])
      const buf = packet.toBuffer()
      const last = buf.length
      // rdata: C0 xx, 00, 01, 40 (own name, block 0, one byte, A)
      expect(buf[last - 5]).to.equal(0xc0)
      expect([...buf.subarray(last - 3)]).to.eql([0, 1, 0x40])
    })

    it('[rfc6762-6.1-p11-r1] reads an NSEC whose next name is not its own name, and takes its types', () => {
      const header = Buffer.from('\x01a\x05local\x00\x00\x2f\x00\x01\x00\x00\x00\x78', 'latin1')
      const next = Buffer.from('\x05other\x05local\x00', 'latin1')
      const bitmap = Buffer.from([0, 1, 0x40])
      const rdlength = Buffer.alloc(2)
      rdlength.writeUInt16BE(next.length + bitmap.length)
      const record = ResourceRecord.fromBuffer(
        new BufferWrapper(Buffer.concat([header, rdlength, next, bitmap]))
      ) as NSECRecord

      expect(record).to.be.instanceOf(NSECRecord)
      expect(record.existing).to.eql([RType.A])
    })

    it('[rfc6762-6.1-p13-r1] never sets the NSEC bit in the NSEC records it makes', async () => {
      const sent = await s.ask(
        query([q('boat.local.', RType.AAAA), q('Inst._http._tcp.local.', 99)])
      )
      const nsecs = sent
        .flatMap(({ packet }) => [...packet.answers, ...packet.additionals])
        .filter((r) => r.rrtype === RType.NSEC) as NSECRecord[]

      expect(nsecs.length).to.be.greaterThan(1)
      nsecs.forEach((nsec) => expect(nsec.existing).to.not.include(RType.NSEC))
    })
  })

  describe('16 character set', () => {
    const nameOnWire = (name: string) => {
      const wrapper = new BufferWrapper()
      new QueryRecord({ name }).writeTo(wrapper)
      return wrapper.unwrap()
    }

    it('[rfc6762-16-p2-r1] [rfc6762-16-p5-r1] writes a name as UTF-8, not as punycode', () => {
      const buf = nameOnWire('Möwe._http._tcp.local.')

      expect(buf.subarray(0, 6).equals(Buffer.from([5, 0x4d, 0xc3, 0xb6, 0x77, 0x65]))).to.equal(
        true
      )
      expect(buf.includes(Buffer.from('xn--'))).to.equal(false)
      expect(
        new Packet(query([q('Möwe._http._tcp.local.')]).toBuffer()).questions[0].name
      ).to.equal('Möwe._http._tcp.local.')
    })

    it('[rfc6762-16-p3-r1] keeps a U+FEFF at the start of a name as a character of it', () => {
      const name = '\ufeffboat.local.'
      const parsed = new Packet(query([q(name)]).toBuffer())

      expect(parsed.questions[0].name).to.equal(name)
      expect(nameOnWire(name).includes(Buffer.from([0xef, 0xbb, 0xbf]))).to.equal(true)
    })

    const dotted = (...sizes: number[]) => sizes.map((n) => 'a'.repeat(n)).join('.') + '.'

    it('[rfc6762-AppC-p4-r1] [rfc6762-AppC-p5-r1] reads names of 255 octets and refuses names that are longer', () => {
      const name = dotted(63, 63, 63, 61)
      expect(nameOnWire(name).length - 4).to.equal(255)
      expect(new BufferWrapper(nameOnWire(name)).readFQDN()).to.equal(name)

      expect(() => new BufferWrapper(nameOnWire(dotted(63, 63, 63, 63))).readFQDN()).to.throw()
    })

    // The name below is 255 bytes plus the terminating zero: the library stops one byte short.
    it.fails(
      '[rfc6762-AppC-p23-r1] [rfc6762-AppC-p20-r1] supports names of 255 bytes plus the terminating zero',
      () => {
        const name = dotted(63, 63, 63, 62)
        expect(nameOnWire(name).length - 4).to.equal(256)

        expect(new BufferWrapper(nameOnWire(name)).readFQDN()).to.equal(name)
      }
    )

    it.fails(
      '[rfc6762-16-p2-r2] writes a name as precomposed UTF-8 (NFC) even when it was given decomposed',
      () => {
        const decomposed = 'Cafe\u0301._http._tcp.local.'
        const buf = nameOnWire(decomposed)

        expect(buf.includes(Buffer.from('Caf\u00e9', 'utf8'))).to.equal(true)
      }
    )

    it.fails(
      '[rfc6762-16-p6-r2] matches the case of ASCII letters only, so Möwe and MÖWE are different names',
      async () => {
        const sent = await s.ask(query([q('Boat.local.', RType.A)]))
        expect(sent, 'ASCII case folds').to.have.lengthOf(1)

        s.stop()
        const fresh = await running({ host: 'möwe' })
        const reply = await fresh.ask(query([q('MÖWE.local.', RType.A)]))
        fresh.stop()
        expect(reply, 'non-ASCII letters compare by their bytes').to.have.lengthOf(0)
      }
    )
  })
})
