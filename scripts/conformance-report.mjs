#!/usr/bin/env node
// Conformance report for RFC 6762 and RFC 6763.
//
// Reads docs/conformance/rfc6762.json and rfc6763.json, scans src/*.test.ts for
// tests whose title carries an id like [rfc6762-8.1-p3-r1], prints the progress
// writes docs/conformance/README.md
// and the overview table in README.md.
//
//   node scripts/conformance-report.mjs          report, exit 1 on inconsistencies
//   node scripts/conformance-report.mjs --sync   also rewrite the "tests" lists of the matrices
//   node scripts/conformance-report.mjs --check  write nothing, exit 1 if a report is out of date
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import console from 'node:console'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const docs = path.join(root, 'docs', 'conformance')
const srcDir = path.join(root, 'src')
const sync = process.argv.includes('--sync')
const check = process.argv.includes('--check')
if (sync && check) {
  console.error('--sync and --check cannot be used together')
  process.exit(1)
}

const TITLE = /\b(?:it|test)(\.fails|\.todo|\.skip)?\(\s*(['"`])((?:\\.|(?!\2).)*)\2/gs
const TAG = /\[(rfc\d{4}-[^\]\s]+-r\d+)\]/g

// id -> [{ file, title, kind }]
const found = new Map()
for (const file of fs
  .readdirSync(srcDir)
  .filter((f) => f.endsWith('.test.ts'))
  .sort()) {
  const text = fs.readFileSync(path.join(srcDir, file), 'utf8')
  for (const m of text.matchAll(TITLE)) {
    const title = m[3].replace(/\\'/g, "'")
    const kind = { '.fails': 'fails', '.todo': 'todo', '.skip': 'skip' }[m[1]] ?? 'pass'
    const clean = title.replace(/^(\s*\[rfc\d{4}-[^\]]+\])+\s*/, '')
    for (const id of new Set([...title.matchAll(TAG)].map((x) => x[1]))) {
      if (!found.has(id)) found.set(id, [])
      found.get(id).push({ file, title: clean, kind })
    }
  }
}

const errors = []
const names = { 6762: 'RFC 6762 (Multicast DNS)', 6763: 'RFC 6763 (DNS-Based Service Discovery)' }
const known = new Set()
const results = []

// --check compares instead of writing
const output = (file, content) => {
  if (!check) fs.writeFileSync(file, content)
  else if (fs.readFileSync(file, 'utf8') !== content)
    errors.push(`${path.relative(root, file)} is out of date (run npm run conformance)`)
}

const sectionKey = (s) =>
  s
    .replace(/^App/, 'Z.')
    .split('.')
    .map((x) => (/^\d+$/.test(x) ? x.padStart(4, '0') : x))
    .join('.')

for (const rfc of [6762, 6763]) {
  const file = path.join(docs, `rfc${rfc}.json`)
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
  const stats = new Map()
  const total = { requirements: 0, covered: 0, gap: 0, uncovered: 0, na: 0, deviation: 0 }
  const lists = { gap: [], uncovered: [], deviation: [] }
  for (const e of doc.entries) {
    if (known.has(e.id)) {
      errors.push(`${e.id}: id used by more than one entry`)
      continue
    }
    known.add(e.id)
    const hits = found.get(e.id) ?? []
    const listed = new Set(e.tests)
    const actual = hits.map((h) => `${h.file} :: ${h.title}`)
    if (sync) e.tests = [...new Set(actual)].sort()
    else {
      for (const t of e.tests)
        if (!actual.includes(t)) errors.push(`${e.id}: names a test that does not exist: ${t}`)
      for (const t of actual)
        if (!listed.has(t))
          errors.push(`${e.id}: test not listed in the matrix (run with --sync): ${t}`)
    }
    for (const k of ['applicability', 'level', 'section', 'summary'])
      if (!e[k]) errors.push(`${e.id}: missing ${k}`)
    if (!['implemented', 'not-applicable', 'gap', 'deviation'].includes(e.applicability))
      errors.push(`${e.id}: unknown applicability ${e.applicability}`)
    if ((e.applicability === 'not-applicable' || e.applicability === 'deviation') && !e.reason)
      errors.push(`${e.id}: ${e.applicability} needs a reason`)
    if (e.applicability === 'deviation' && !['SHOULD', 'SHOULD NOT', 'MAY'].includes(e.level))
      errors.push(`${e.id}: a ${e.level} cannot be a deviation`)
    if (e.applicability === 'gap' && !e.finding) errors.push(`${e.id}: gap needs a finding`)
    if (e.finding && !doc.findings?.[e.finding])
      errors.push(`${e.id}: finding ${e.finding} has no description in "findings"`)

    const s = stats.get(e.section) ?? {
      requirements: 0,
      covered: 0,
      gap: 0,
      uncovered: 0,
      na: 0,
      deviation: 0
    }
    stats.set(e.section, s)
    const passing = hits.some((h) => h.kind === 'pass')
    const failing = hits.some((h) => h.kind === 'fails' || h.kind === 'todo')
    let bucket
    if (e.applicability === 'not-applicable') bucket = 'na'
    else if (e.applicability === 'deviation') bucket = 'deviation'
    else if (e.applicability === 'gap') {
      bucket = 'gap'
      // passing tests of sub-cases are fine as long as one test documents the gap
      if (passing && !failing) errors.push(`${e.id}: marked gap but only passing tests cover it`)
    } else if (failing) {
      bucket = 'gap'
      errors.push(`${e.id}: has a fails/todo test, so the entry must be marked gap`)
    } else bucket = passing ? 'covered' : 'uncovered'
    if (e.applicability === 'deviation' && !passing)
      errors.push(`${e.id}: a deviation needs a passing test that pins the chosen behaviour`)
    if (e.applicability === 'gap' && !failing) bucket = 'uncovered-gap'
    const b = bucket === 'uncovered-gap' ? 'uncovered' : bucket
    s[b === 'na' ? 'na' : b]++
    total[b]++
    if (b !== 'na') s.requirements++
    if (b !== 'na') total.requirements++
    if (bucket === 'uncovered-gap') lists.gap.push(e)
    else if (b === 'gap') lists.gap.push(e)
    else if (b === 'uncovered') lists.uncovered.push(e)
    else if (b === 'deviation') lists.deviation.push(e)
  }
  if (sync) fs.writeFileSync(file, JSON.stringify(doc, null, 2) + '\n')
  results.push({ rfc, doc, stats, total, lists })
}

for (const [id, hits] of found) {
  if (!known.has(id))
    errors.push(`unknown id ${id} in ${[...new Set(hits.map((h) => h.file))].join(', ')}`)
}

// requirements here excludes not-applicable entries; deviations are listed but are
// neither covered nor a gap, so they stay out of the denominator too.
const pct = (t) => {
  const d = t.requirements - t.deviation
  return d ? ((100 * t.covered) / d).toFixed(1) : '0.0'
}
const row = (label, s) =>
  `| ${label} | ${s.requirements} | ${s.covered} | ${s.gap} | ${s.uncovered} | ${s.na} | ${s.deviation} |`
const head =
  '| Section | Requirements | Covered | Known gap (fails/todo or marked gap) | Not covered | Not applicable | Deviation |\n|---|---:|---:|---:|---:|---:|---:|'

let md = `# Conformance with RFC 6762 and RFC 6763

Generated by \`npm run conformance\` (scripts/conformance-report.mjs). Do not edit by hand.

The matrices are docs/conformance/rfc6762.json and docs/conformance/rfc6763.json: one entry per
requirement, with \`level\`, \`applicability\` and the tests that cover it. A test is tied to a
requirement by putting the id in its title: \`it('[rfc6762-8.1-p3-r1] ...')\`, or several ids as
\`[id1] [id2] title\`.

Ids read \`rfc<NNNN>-<section>-p<paragraph>-r<k>\`: the Nth blank-line separated paragraph of the
section in the RFC text, and the kth rule in it. \`-info\` entries stand for the paragraphs of a
section that state no testable rule. Ids never change once published.

Columns:

- Requirements: all entries that are not not-applicable.
- Covered: at least one passing test, and no \`it.fails\` or \`it.todo\` test.
- Known gap: the library does not follow the requirement; a test marked \`it.fails\` or \`it.todo\`
  documents it, with the review finding in the matrix.
- Not covered: applies, but no test yet. Entries with \`reviewed: false\` were taken from the RFC text
  automatically and have not been judged one by one.
- Not applicable: the library does not do what the rule is about; the matrix gives the reason.
- Deviation: a SHOULD or MAY that the maintainers chose not to follow, with the reason. A passing
  test pins the chosen behaviour. Deviations count as neither covered nor gap and are left out of
  the progress figure. A MUST can never be a deviation.

Paragraphs without an RFC 2119 keyword are mostly explanation and are recorded as informational
(not applicable) unless a test was written for them; RFC 6763 has few keywords, so its totals are
small and the figure says less than the one for RFC 6762.

Known gaps marked with a branch are fixed on that branch; once it is merged the matching
\`it.fails\` test turns red and must become a normal test.

Progress = covered / (requirements - deviations). The level of an entry is the strongest keyword of
its paragraph unless the matrix says otherwise.

`
for (const { rfc, doc, stats, total, lists } of results) {
  console.log(`\n${names[rfc]}`)
  console.log('section        reqs  covered  gap  uncovered  n/a  deviation')
  md += `## ${names[rfc]}\n\n**Progress: ${pct(total)} %** (${total.covered} of ${total.requirements - total.deviation} requirements covered by a passing test)\n\n${head}\n`
  for (const sec of [...stats.keys()].sort((a, b) => sectionKey(a).localeCompare(sectionKey(b)))) {
    const s = stats.get(sec)
    console.log(
      `${sec.padEnd(14)} ${String(s.requirements).padStart(4)} ${String(s.covered).padStart(8)} ${String(s.gap).padStart(4)} ${String(s.uncovered).padStart(10)} ${String(s.na).padStart(4)} ${String(s.deviation).padStart(10)}`
    )
    md += row(sec, s) + '\n'
  }
  md += row('**Total**', total) + '\n\n'
  console.log(
    `${'TOTAL'.padEnd(14)} ${String(total.requirements).padStart(4)} ${String(total.covered).padStart(8)} ${String(total.gap).padStart(4)} ${String(total.uncovered).padStart(10)} ${String(total.na).padStart(4)} ${String(total.deviation).padStart(10)}`
  )
  console.log(
    `Progress: ${pct(total)} % (${total.covered} / ${total.requirements - total.deviation})`
  )

  const section = (title, list, extra) => {
    if (!list.length) return
    md += `### ${title}\n\n| Id | Level | Summary | ${extra[0]} |\n|---|---|---|---|\n`
    for (const e of list)
      md += `| ${e.id} | ${e.level} | ${e.summary.replace(/\|/g, '/')} | ${extra[1](e).replace(/\|/g, '/')} |\n`
    md += '\n'
  }
  section('Deliberate deviations', lists.deviation, ['Reason', (e) => e.reason])
  section('Known gaps', lists.gap, [
    'Finding',
    (e) =>
      `${e.finding}: ${doc.findings?.[e.finding]}` +
      (e.fixedOnBranch ? ` (fix on branch ${e.fixedOnBranch})` : '')
  ])
  section('Applicable but not covered by a test', lists.uncovered, [
    'Reviewed',
    (e) => (e.reviewed ? 'yes' : 'no')
  ])
}

output(path.join(docs, 'README.md'), md)

// The overview in the main README. Padded the way Prettier formats tables, so
// that a fresh report passes "prettier --check".
const table = [
  ['RFC', 'Progress', 'Covered', 'Known gaps', 'Untested', 'Deviations'],
  ...results.map(({ rfc, total }) => {
    const percent = pct(total)
    return [
      `[${rfc}](https://www.rfc-editor.org/rfc/rfc${rfc}) ${rfc === 6762 ? 'mDNS' : 'DNS-SD'}`,
      `${percent} %`,
      `${total.covered} of ${total.requirements - total.deviation}`,
      String(total.gap),
      String(total.uncovered),
      total.deviation
        ? `[${total.deviation}](docs/conformance/README.md#deliberate-deviations)`
        : '0'
    ]
  })
]
const widths = table[0].map((_, i) => Math.max(...table.map((r) => r[i].length)))
const line = (cells) => `| ${cells.map((c, i) => c.padEnd(widths[i])).join(' | ')} |`
const overview = [line(table[0]), line(widths.map((w) => '-'.repeat(w)))]
  .concat(table.slice(1).map(line))
  .join('\n')

const readmePath = path.join(root, 'README.md')
const readme = fs.readFileSync(readmePath, 'utf8')
const block = /(<!-- conformance:start -->\n\n)[\s\S]*?(\n\n<!-- conformance:end -->)/
if (!block.test(readme)) errors.push('README.md: the conformance markers are missing')
else
  output(
    readmePath,
    readme.replace(block, (_, start, end) => start + overview + end)
  )

if (errors.length) {
  console.error(`\n${errors.length} problem(s):`)
  for (const e of errors) console.error('  ' + e)
  process.exit(1)
}
