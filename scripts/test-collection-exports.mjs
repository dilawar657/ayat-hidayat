import { mkdir, mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'

const endpoint = process.env.PWA_CDP_URL || 'http://127.0.0.1:9334'
const origin = (process.env.PWA_TEST_ORIGIN || 'http://127.0.0.1:8765').replace(/\/$/u, '')
const outputDirectory = process.env.COLLECTION_EXPORT_DIR || await mkdtemp(join(tmpdir(), 'ayat-hidayat-exports-'))
await mkdir(outputDirectory, { recursive: true })

const targets = await (await fetch(`${endpoint}/json/list`)).json()
const page = targets.find((target) => target.type === 'page' && target.url.startsWith(`${origin}/`))
if (!page) throw new Error(`Open ${origin} in Chrome with remote debugging enabled at ${endpoint}.`)
const socket = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject })
let commandId = 0
const pending = new Map()
const runtimeErrors = []
const consoleErrors = []
socket.onmessage = ({ data }) => {
  const message = JSON.parse(data)
  if (message.method === 'Runtime.exceptionThrown') runtimeErrors.push(message.params.exceptionDetails.text)
  if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') consoleErrors.push(message.params.entry.text)
  if (!message.id || !pending.has(message.id)) return
  const handler = pending.get(message.id)
  pending.delete(message.id)
  if (message.error) handler.reject(new Error(message.error.message))
  else handler.resolve(message.result)
}

function command(method, params = {}) {
  const id = ++commandId
  socket.send(JSON.stringify({ id, method, params }))
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
}

async function evaluate(expression, awaitPromise = true) {
  const response = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise })
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.text)
  return response.result.value
}

async function waitFor(expression, label, timeout = 60000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    const result = await evaluate(expression)
    if (result) return result
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function waitForFile(filename, timeout = 60000) {
  const path = join(outputDirectory, filename)
  const started = Date.now()
  while (Date.now() - started < timeout) {
    try {
      const details = await stat(path)
      if (details.size > 0) return path
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error(`Timed out waiting for download ${filename}`)
}

function normalizeText(text) {
  return String(text || '')
    .normalize('NFC')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
}

function scriptCharacterCount(text) {
  return [...text].filter((character) => {
    const codePoint = character.codePointAt(0)
    return (codePoint >= 0x0600 && codePoint <= 0x08ff) ||
      (codePoint >= 0xfb50 && codePoint <= 0xfdff) ||
      (codePoint >= 0xfe70 && codePoint <= 0xfeff)
  }).length
}

async function inspectPdf(path, metadata, mustBeMultipage) {
  const bytes = new Uint8Array(await readFile(path))
  const byteLength = bytes.byteLength
  if (new TextDecoder().decode(bytes.subarray(0, 5)) !== '%PDF-') throw new Error(`${metadata.filename} is not a PDF.`)
  const rawPdf = Buffer.from(bytes).toString('latin1')
  const embeddedFontCount = (rawPdf.match(/\/FontFile2\b/gu) || []).length
  if (embeddedFontCount < 3) throw new Error(`${metadata.filename} does not embed all required fonts.`)
  const loadingTask = getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, verbosity: 0 })
  const pdf = await loadingTask.promise
  const pageText = []
  for (let number = 1; number <= pdf.numPages; number++) {
    const pageData = await pdf.getPage(number)
    const content = await pageData.getTextContent()
    const text = normalizeText(content.items.map((item) => item.str || '').join(' '))
    if (!text) throw new Error(`${metadata.filename} contains a blank page (${number}/${pdf.numPages}).`)
    const viewport = pageData.getViewport({ scale: 1 })
    if (Math.abs(viewport.width - 595.28) > 1 || Math.abs(viewport.height - 841.89) > 1) {
      throw new Error(`${metadata.filename} has an unexpected page size on page ${number}: ${viewport.width} × ${viewport.height}.`)
    }
    if (!text.includes(`${number} / ${pdf.numPages}`)) throw new Error(`${metadata.filename} is missing page numbering on page ${number}.`)
    pageText.push(text)
  }
  if (mustBeMultipage && pdf.numPages < 2) throw new Error(`${metadata.filename} should flow across multiple pages.`)
  const extracted = normalizeText(pageText.join(' '))
  if (!extracted.includes(normalizeText(metadata.title))) throw new Error(`${metadata.filename} is missing its collection title.`)
  const bodyText = normalizeText([
    pageText[0],
    ...pageText.slice(1).map((text) => text.split(normalizeText(metadata.title)).join(''))
  ].join(' ').replace(/\b\d+\s*\/\s*\d+\b/gu, ''))

  let expectedScriptCharacters = 0
  for (const [index, entry] of metadata.entries.entries()) {
    for (const reference of entry.references) {
      if (!extracted.includes(normalizeText(reference))) throw new Error(`${metadata.filename} is missing reference ${reference} for entry ${index + 1}.`)
    }
    for (const field of ['arabic', 'urdu', 'english']) {
      const segments = Array.isArray(entry[field]) ? entry[field] : [entry[field]]
      if (!segments.length || segments.some((segment) => !segment)) {
        throw new Error(`${metadata.filename} has an empty ${field} source value for entry ${index + 1}.`)
      }
      for (const segment of segments) {
        if (field === 'english') {
          const expected = normalizeText(segment)
          if (!bodyText.includes(expected)) throw new Error(`${metadata.filename} is missing or truncates English text for entry ${index + 1}: ${expected.slice(0, 48)}`)
        } else {
          expectedScriptCharacters += scriptCharacterCount(segment)
        }
      }
    }
  }
  if (scriptCharacterCount(extracted) < expectedScriptCharacters * 0.5) {
    throw new Error(`${metadata.filename} is missing Arabic/Urdu script glyphs from its rendered text.`)
  }
  await loadingTask.destroy()
  return { pages: pageText.length, bytes: byteLength, embeddedFontCount, output: path }
}

async function exportCollection(testCase) {
  await command('Page.navigate', { url: `${origin}/${testCase.route}` })
  await waitFor(`document.querySelector('${testCase.selector}')`, `${testCase.label} page`)
  const metadataText = await evaluate(`(async()=>{const collection=await window.AyatExport.resolveCollection(${JSON.stringify(testCase.key)});return JSON.stringify({
    key:${JSON.stringify(testCase.key)},filename:collection.filename,title:collection.title,titleUrdu:collection.titleUrdu,titleArabic:collection.titleArabic,
    entries:collection.entries.map(entry=>entry.kind==='quran'
      ? {references:entry.ayahs.map(ayah=>ayah.reference),arabic:entry.ayahs.map(ayah=>ayah.arabic),urdu:entry.ayahs.map(ayah=>ayah.urduMeaning),english:entry.ayahs.map(ayah=>ayah.englishMeaning)}
      : {references:[entry.references],arabic:[entry.arabic],urdu:[entry.urdu],english:[entry.english]})
  })})()`)
  const metadata = JSON.parse(metadataText)
  if (metadata.entries.length !== testCase.expectedEntries) {
    throw new Error(`${testCase.label}: expected ${testCase.expectedEntries} entries, found ${metadata.entries.length}.`)
  }

  await evaluate(`document.querySelector('[data-open-collection="${testCase.key}"]').click()`, false)
  await waitFor("document.querySelector('#collection-share-modal [data-collection-action=\"posters\"]')", `${testCase.label} poster dialog`)
  const removedPdfControls = await evaluate(`!document.querySelector('[data-collection-action="pdf"]') && !document.querySelector('[data-collection-action="share"]')`)
  if (!removedPdfControls) throw new Error(`${testCase.label} still exposes PDF or PDF-share controls.`)
  await evaluate("document.querySelector('#collection-share-modal [data-collection-action=\"posters\"]').click()", false)
  await waitFor("document.querySelectorAll('#collection-poster-results [data-download-poster]').length > 0", `${testCase.label} poster generation`, 120000)
  const posterCount = await evaluate("document.querySelectorAll('#collection-poster-results [data-download-poster]').length")
  if (!posterCount) throw new Error(`${testCase.label} produced no poster images.`)
  console.log(`PASS POSTERS ${metadata.filename.replace(/\.pdf$/i, '')}: ${metadata.entries.length} entries, ${posterCount} PNG poster(s), PDF controls absent`)
  return { metadata, posterCount }
}

try {
  await command('Runtime.enable')
  await command('Log.enable')
  await command('Network.enable')
  await command('Page.enable')
  await command('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1, connectionType: 'wifi' })
  await command('Log.clear')
  consoleErrors.length = 0
  runtimeErrors.length = 0
  await command('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
  await command('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: outputDirectory })
  await evaluate("localStorage.removeItem('locale')", false)
  await command('Page.navigate', { url: `${origin}/#/` })
  await waitFor('window.AyatExport && document.querySelector(".site-header")', 'site export interface')

  const testCases = [
    { key: 'surah:52', route: '#/surah/52', selector: '.ahkam-card', label: 'Surah At-Tur', expectedEntries: 4 },
    { key: 'surah:58', route: '#/surah/58', selector: '.ahkam-card', label: 'Surah Al-Mujadilah', expectedEntries: 8 },
    { key: 'surah:2', route: '#/surah/2', selector: '.ahkam-card', label: 'complete Surah Al-Baqarah', expectedEntries: 18, mustBeMultipage: true },
    { key: 'surah:90', route: '#/surah/90', selector: '.ahkam-card', label: 'Surah Al-Balad', expectedEntries: 5 },
    { key: 'topic:worship-faith', route: '#/topic/worship-faith', selector: '.topic-detail-heading', label: 'complete Worship & Faith topic', expectedEntries: 102, mustBeMultipage: true },
    { key: 'topic:charity-helping', route: '#/topic/charity-helping', selector: '.topic-detail-heading', label: 'Charity & Helping Others topic', expectedEntries: 13, mustBeMultipage: true },
    { key: 'duas:all', route: '#/duas', selector: '.duas-page-heading', label: 'complete Dua catalog', expectedEntries: 47, mustBeMultipage: true },
    { key: 'salah:all', route: '#/duas-in-salah', selector: '.duas-page-heading', label: 'Duas in Salah', expectedEntries: 9, mustBeMultipage: true }
  ]
  const exports = []
  for (const testCase of testCases) exports.push(await exportCollection(testCase))

  await command('Page.navigate', { url: `${origin}/#/duas` })
  await waitFor("document.querySelector('[data-open-collection=\"duas:all\"]')", 'Dua poster action')
  await evaluate("document.querySelector('[data-open-collection=\"duas:all\"]').click()", false)
  await waitFor("document.querySelector('#collection-share-modal [data-collection-action=\"posters\"]')", 'Dua poster dialog')
  await evaluate("document.querySelector('#collection-share-modal [data-collection-action=\"posters\"]').click()", false)
  await waitFor("document.querySelectorAll('#collection-poster-results [data-download-poster]').length > 1", 'poster series')
  const posterReport = await evaluate(`(()=>{
    const buttons=[...document.querySelectorAll('#collection-poster-results [data-download-poster]')]
    const canvases=buttons.map(button=>button.parentElement.querySelector('canvas'))
    return {count:buttons.length,canvases:canvases.map(canvas=>{
      const context=canvas.getContext('2d')
      const data=context.getImageData(0,0,canvas.width,canvas.height).data
      const colors=new Set()
      for(let index=0;index<data.length;index+=448)colors.add(\`\${data[index]},\${data[index+1]},\${data[index+2]},\${data[index+3]}\`)
      return {width:canvas.width,height:canvas.height,colors:colors.size}
    }),fonts:['Noto Poster Arabic','Noto Poster Urdu','Noto Poster Sans'].map(name=>document.fonts.check(\`16px "\${name}"\`))}
  })()`)
  if (posterReport.count < 2 || posterReport.canvases.some((canvas) => canvas.width !== 1080 || canvas.height !== 1620 || canvas.colors < 3) ||
      posterReport.fonts.some((loaded) => !loaded)) throw new Error(`PNG poster rendering is incomplete: ${JSON.stringify(posterReport)}`)
  const posterIndexes = [...new Set([0, Math.floor(posterReport.count / 2), posterReport.count - 1])]
  for (const index of posterIndexes) {
    const filename = `Ayat-e-Hidayat-Complete-Duas-Poster-${String(index + 1).padStart(2, '0')}.png`
    await evaluate(`document.querySelector('#collection-poster-results [data-download-poster="${index}"]').click()`, false)
    const path = await waitForFile(filename)
    const image = await readFile(path)
    if (image.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || image.readUInt32BE(16) !== 1080 || image.readUInt32BE(20) !== 1620) {
      throw new Error(`PNG export is invalid or has the wrong dimensions: ${filename}`)
    }
    console.log(`PASS PNG ${filename}: ${image.length} bytes, 1080 × 1620 (2:3); embedded Arabic, Urdu, and English fonts loaded`)
  }

  await command('Page.navigate', { url: `${origin}/#/surah/90` })
  await waitFor("document.querySelector('[data-open-collection=\"surah:90\"]')", 'collection share action')
  await evaluate("document.querySelector('[data-open-collection=\"surah:90\"]').click()", false)
  await waitFor("document.querySelector('#collection-share-modal [data-collection-action=\"posters\"]')", 'collection poster dialog')
  const noPdfControls = await evaluate(`!document.querySelector('[data-collection-action="pdf"]') && !document.querySelector('[data-collection-action="share"]')`)
  if (!noPdfControls) throw new Error('Collection dialog still contains PDF controls.')
  const posterFooter = await evaluate(`(async()=>{window.__posterFillText=[];window.__posterQrDraws=[];const originalFillText=CanvasRenderingContext2D.prototype.fillText;const originalDrawImage=CanvasRenderingContext2D.prototype.drawImage;CanvasRenderingContext2D.prototype.fillText=function(text,...args){window.__posterFillText.push(String(text));return originalFillText.call(this,text,...args)};CanvasRenderingContext2D.prototype.drawImage=function(image,...args){if(String(image.src||'').includes('whatsapp-community-qr.png'))window.__posterQrDraws.push(args);return originalDrawImage.call(this,image,...args)};const collection=await window.AyatExport.resolveCollection('surah:90');await window.AyatExport.createCollectionPosters(collection);CanvasRenderingContext2D.prototype.fillText=originalFillText;CanvasRenderingContext2D.prototype.drawImage=originalDrawImage;return {text:window.__posterFillText,qrCount:window.__posterQrDraws.length}})()`)
  if (!posterFooter.text.includes('https://ayat-hidayat.netlify.app/') ||
      posterFooter.text.some((text) => text.includes('https://chat.whatsapp.com/G59zMmNWFcD20steVXYVvA')) ||
      posterFooter.qrCount < 1) {
    throw new Error('Collection poster footer is missing the website or WhatsApp community QR.')
  }
  console.log('PASS collection posters: PDF removed; website and WhatsApp community QR verified')

  await command('Page.navigate', { url: `${origin}/#/surah/90` })
  await waitFor("document.querySelector('[data-share-commandment]')", 'individual Ayah share action')
  await evaluate(`(()=>{window.__shareFillText=[];window.__shareQrDraws=[];const originalFillText=CanvasRenderingContext2D.prototype.fillText;const originalDrawImage=CanvasRenderingContext2D.prototype.drawImage;CanvasRenderingContext2D.prototype.fillText=function(text,...args){window.__shareFillText.push(String(text));return originalFillText.call(this,text,...args)};CanvasRenderingContext2D.prototype.drawImage=function(image,...args){if(String(image.src||'').includes('whatsapp-community-qr.png'))window.__shareQrDraws.push(args);return originalDrawImage.call(this,image,...args)}})()`, false)
  await evaluate("document.querySelector('[data-share-commandment]').click()", false)
  await waitFor("document.querySelector('#share-card-modal')", 'individual Ayah share dialog')
  await waitFor("document.querySelector('#share-card-preview')?.src", 'individual Ayah poster preview')
  const individualFooterText = await evaluate('window.__shareFillText')
  const individualQrCount = await evaluate('window.__shareQrDraws.length')
  if (!individualFooterText.includes('https://ayat-hidayat.netlify.app/') ||
      individualFooterText.some((text) => text.includes('https://chat.whatsapp.com/G59zMmNWFcD20steVXYVvA')) ||
      individualQrCount < 1) {
    throw new Error('Individual Ayah poster is missing the website or WhatsApp community QR.')
  }
  console.log('PASS individual Ayah picture: website and WhatsApp community QR verified')

  await command('Page.navigate', { url: `${origin}/#/duas` })
  await waitFor("document.querySelector('[data-share-dua]')", 'individual Dua share action')
  await evaluate(`(()=>{window.__duaShareFillText=[];window.__duaQrDraws=[];const originalFillText=CanvasRenderingContext2D.prototype.fillText;const originalDrawImage=CanvasRenderingContext2D.prototype.drawImage;CanvasRenderingContext2D.prototype.fillText=function(text,...args){window.__duaShareFillText.push(String(text));return originalFillText.call(this,text,...args)};CanvasRenderingContext2D.prototype.drawImage=function(image,...args){if(String(image.src||'').includes('whatsapp-community-qr.png'))window.__duaQrDraws.push(args);return originalDrawImage.call(this,image,...args)}})()`, false)
  await evaluate("document.querySelector('[data-share-dua]').click()", false)
  await waitFor("document.querySelector('#share-card-modal')", 'individual Dua share dialog')
  await waitFor("document.querySelector('#share-card-preview')?.src", 'individual Dua poster preview')
  const duaFooterText = await evaluate('window.__duaShareFillText')
  const duaQrCount = await evaluate('window.__duaQrDraws.length')
  if (!duaFooterText.includes('https://ayat-hidayat.netlify.app/') ||
      duaFooterText.some((text) => text.includes('https://chat.whatsapp.com/G59zMmNWFcD20steVXYVvA')) ||
      duaQrCount < 1) {
    throw new Error('Individual Dua poster is missing the website or WhatsApp community QR.')
  }
  console.log('PASS individual Dua picture: website and WhatsApp community QR verified')

  if (runtimeErrors.length || consoleErrors.length) {
    throw new Error(`Browser export errors: ${JSON.stringify({ runtimeErrors, consoleErrors })}`)
  }
  console.log(`PASS browser diagnostics: no JavaScript exceptions or console errors; export files saved to ${outputDirectory}`)
} finally {
  socket.close()
}
