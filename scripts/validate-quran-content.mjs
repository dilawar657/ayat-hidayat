import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
const dataDirectory = join(root, 'data')
const directory = join(root, 'data', 'ahkamat')
const files = (await readdir(directory)).filter((name) => /^surah-\d+\.json$/.test(name))
const surahs = JSON.parse(await readFile(join(dataDirectory, 'surahs.json'), 'utf8'))
const topicsData = JSON.parse(await readFile(join(dataDirectory, 'topics.json'), 'utf8'))
const topicReview = JSON.parse(await readFile(join(dataDirectory, 'topic-review.json'), 'utf8'))
const suspiciousScriptText = /[?\uFFFD]|(?:Ã|Â|Ø|Ù|â€|ï¿½|Ð|Ñ)/u
const referencePattern = /^(\d{1,3}):(\d{1,3})(?:[-–—](\d{1,3}))?$/u
const errors = []
let recordsChecked = 0
const recordsById = new Map()
const surahByNumber = new Map(surahs.map((surah) => [Number(surah.number), surah]))

for (const file of files) {
  const document = JSON.parse(await readFile(join(directory, file), 'utf8'))
  const fileSurahNumber = Number(file.match(/^surah-(\d+)\.json$/u)?.[1])
  if (Number(document.surahNumber) !== fileSurahNumber || !surahByNumber.has(fileSurahNumber)) {
    errors.push(`${file} has a Surah number that does not match its file and catalogue entry`)
  }
  for (const [field, value] of Object.entries(document.editorialNote || {})) {
    if (typeof value === 'string' && suspiciousScriptText.test(value)) {
      errors.push(`${file} editorialNote.${field} contains suspicious replacement or mojibake characters`)
    }
  }
  for (const commandment of document.ahkamat || []) {
    recordsChecked += 1
    if (!commandment.id || recordsById.has(commandment.id)) {
      errors.push(`${file} has a missing or duplicate commandment ID: ${commandment.id || '(missing)'}`)
    } else {
      recordsById.set(commandment.id, { commandment, surahNumber: fileSurahNumber, file })
    }

    const fields = [
      ['topicUrdu', commandment.topicUrdu],
      ['editorialNoteUrdu', commandment.editorialNoteUrdu],
      ['translationUrdu', commandment.translationUrdu],
      ['titleUrdu', commandment.titleUrdu],
      ['arabic', commandment.arabic],
      ...(commandment.ayahs || []).flatMap((ayah, index) => [
        [`ayahs[${index}].arabic`, ayah.arabic],
        [`ayahs[${index}].urduMeaning`, ayah.urduMeaning]
      ])
    ]
    for (const [field, value] of fields) {
      if (typeof value === 'string' && suspiciousScriptText.test(value)) {
        errors.push(`${file} ${commandment.id} ${field} contains suspicious replacement or mojibake characters`)
      }
    }

    for (const [field, reference] of [
      ...(commandment.references || []).map((reference) => ['references', reference]),
      ...(commandment.ayahs || []).map((ayah) => ['ayahs', ayah.reference])
    ]) {
      const match = typeof reference === 'string' ? reference.match(referencePattern) : null
      if (!match) {
        errors.push(`${file} ${commandment.id} has an invalid ${field} reference: ${reference || '(missing)'}`)
        continue
      }
      const [, surahNumber, startText, endText] = match
      const start = Number(startText)
      const end = Number(endText || startText)
      if (Number(surahNumber) !== fileSurahNumber || start < 1 || end < start) {
        errors.push(`${file} ${commandment.id} has an out-of-Surah or invalid ${field} reference: ${reference}`)
      }
    }
  }
}

const topicIds = new Set()
const mappedIds = new Set()
if (!Array.isArray(topicsData.topics)) {
  errors.push('Topic directory must contain a topics array')
} else {
  for (const topic of topicsData.topics) {
    if (!topic.id || topicIds.has(topic.id) || !topic.title?.en || !topic.title?.ur || !Array.isArray(topic.commandments)) {
      errors.push(`Invalid or duplicate topic record: ${topic.id || '(missing ID)'}`)
      continue
    }
    topicIds.add(topic.id)
    const linksInTopic = new Set()
    for (const link of topic.commandments) {
      if (!link.id || !Number.isInteger(link.surahNumber) || linksInTopic.has(link.id)) {
        errors.push(`Invalid or duplicate commandment link in topic ${topic.id}: ${link.id || '(missing ID)'}`)
        continue
      }
      linksInTopic.add(link.id)
      const record = recordsById.get(link.id)
      if (!record) {
        errors.push(`Topic ${topic.id} references missing commandment ${link.id}`)
        continue
      }
      if (record.surahNumber !== link.surahNumber) {
        errors.push(`Topic ${topic.id} links ${link.id} to Surah ${link.surahNumber}, but its record is in Surah ${record.surahNumber}`)
      }
      mappedIds.add(link.id)
    }
  }
}

if (topicReview.version !== 1) errors.push('Unsupported topic review metadata version')
const intentionallyUncategorized = new Set()
const notYetReviewed = new Set()
for (const [field, target] of [
  ['intentionallyUncategorized', intentionallyUncategorized],
  ['notYetReviewed', notYetReviewed]
]) {
  const entries = topicReview[field]
  if (!Array.isArray(entries)) {
    errors.push(`Topic review metadata must contain a ${field} array`)
    continue
  }
  for (const id of entries) {
    if (typeof id !== 'string' || target.has(id)) {
      errors.push(`Invalid or duplicate ID in topic review ${field}: ${id || '(missing)'}`)
      continue
    }
    target.add(id)
    if (!recordsById.has(id)) errors.push(`Topic review ${field} references missing commandment ${id}`)
  }
}
for (const topic of topicsData.topics || []) {
  if (typeof topic.title?.ur === 'string' && suspiciousScriptText.test(topic.title.ur)) {
    errors.push(`Topic ${topic.id} title.ur contains suspicious replacement or mojibake characters`)
  }
}

for (const id of intentionallyUncategorized) {
  if (mappedIds.has(id)) errors.push(`Commandment ${id} is both mapped and intentionally uncategorized`)
}
for (const id of notYetReviewed) {
  if (mappedIds.has(id) || intentionallyUncategorized.has(id)) {
    errors.push(`Commandment ${id} has conflicting topic review statuses`)
  }
}
for (const id of recordsById.keys()) {
  if (!mappedIds.has(id) && !intentionallyUncategorized.has(id) && !notYetReviewed.has(id)) {
    errors.push(`Commandment ${id} has not been reviewed for topic membership`)
  }
}

if (errors.length) {
  console.error(errors.join('\n'))
  process.exitCode = 1
} else {
  console.log(`PASS content and reference checks: ${recordsChecked} commandment records; no suspicious script encoding or Surah references.`)
  console.log(`PASS topic consistency: ${topicsData.topics.length} topics; ${mappedIds.size} unique mapped commandments; no broken or duplicate topic links.`)
  console.log(`PASS topic review: ${mappedIds.size} mapped; ${intentionallyUncategorized.size} reviewed but intentionally uncategorized; ${notYetReviewed.size} existing records explicitly marked not yet reviewed.`)
}
