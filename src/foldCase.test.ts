import { describe, expect, it } from 'vitest'
import { foldCase } from './foldCase.js'
import { hash } from './hash.js'
import { QueryRecord } from './QueryRecord.js'
import { ARecord } from './ResourceRecord.js'
import { RType } from './constants.js'

describe('case-insensitive comparison (RFC 6762 section 16)', () => {
  it('should fold A to Z only', () => {
    expect(foldCase('Möwe É İ ABC.local.')).to.equal('möwe É İ abc.local.')
  })

  it('should treat ASCII letters of either case as the same name', () => {
    const record = new ARecord({ name: 'Boat.local.', address: '192.168.1.5' })

    expect(record.canAnswer(new QueryRecord({ name: 'bOAT.LOCAL.', qtype: RType.A }))).to.be.true
    expect(hash('Boat.local.')).to.equal(hash('boat.local.'))
  })

  it('should keep other letters of different case apart', () => {
    const record = new ARecord({ name: 'é.local.', address: '192.168.1.5' })

    expect(record.canAnswer(new QueryRecord({ name: 'É.local.', qtype: RType.A }))).to.be.false
    expect(hash('é.local.')).to.not.equal(hash('É.local.'))
  })
})
