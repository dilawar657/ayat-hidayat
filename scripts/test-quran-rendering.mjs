import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
const endpoint = process.env.PWA_CDP_URL || 'http://127.0.0.1:9334'
const origin = (process.env.PWA_TEST_ORIGIN || 'http://127.0.0.1:8765').replace(/\/$/u, '')
const requestedSurahNumbers = [18, 19, 52, 58, 63, 87, 90, 94, 95, 97, 102, 105, 108, 111]
const newRecords = []
for (const surahNumber of requestedSurahNumbers) {
  const source = JSON.parse(await readFile(join(root, `data/ahkamat/surah-${surahNumber}.json`), 'utf8'))
  newRecords.push(...source.ahkamat.map((commandment) => ({ surahNumber, commandment })))
}
const newRecordIds = new Set(newRecords.map(({ commandment }) => commandment.id))
const dailyIndex = JSON.parse(await readFile(join(root, 'data/daily-guidance-index.json'), 'utf8'))
const missingDailyIds = newRecords
  .map(({ commandment }) => commandment.id)
  .filter((id) => !dailyIndex.records.some((record) => record.id === id))
if (missingDailyIds.length) throw new Error(`New commandments missing from Daily Guidance index: ${missingDailyIds.join(', ')}`)
if (newRecords.length !== 57) throw new Error(`Expected 57 new commandment records, found ${newRecords.length}`)
const targets = await (await fetch(`${endpoint}/json/list`)).json()
const page = targets.find((target) => target.type === 'page' && target.url.startsWith(origin))
if (!page) throw new Error('Open the local site in headless Chrome with remote debugging port 9334 first.')

const socket = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject })
let commandId = 0
const pending = new Map()
const consoleErrors = []
const runtimeErrors = []
const failedRequests = []
const requestUrls = new Map()
socket.onmessage = ({ data }) => {
  const message = JSON.parse(data)
  if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') consoleErrors.push({ text: message.params.entry.text, url: message.params.entry.url, source: message.params.entry.source })
  if (message.method === 'Runtime.exceptionThrown') runtimeErrors.push(message.params.exceptionDetails.text)
  if (message.method === 'Network.requestWillBeSent') requestUrls.set(message.params.requestId, message.params.request.url)
  if (message.method === 'Network.loadingFailed') failedRequests.push({ url: requestUrls.get(message.params.requestId), error: message.params.errorText, canceled: message.params.canceled })
  if (message.method === 'Network.responseReceived' && message.params.response.status >= 400) failedRequests.push({ url: message.params.response.url, status: message.params.response.status })
  if (!message.id || !pending.has(message.id)) return
  const { resolve, reject } = pending.get(message.id)
  pending.delete(message.id)
  if (message.error) reject(new Error(message.error.message))
  else resolve(message.result)
}
function command(method, params = {}) {
  const id = ++commandId
  socket.send(JSON.stringify({ id, method, params }))
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
}
async function evaluate(expression, awaitPromise = true) {
  const response = await command('Runtime.evaluate', { expression, awaitPromise, returnByValue: true })
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.text)
  return response.result.value
}
async function waitFor(expression, label, timeout = 30000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    const result = await evaluate(expression)
    if (result) return result
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

try {
  await command('Runtime.enable')
  await command('Log.enable')
  await command('Network.enable')
  await command('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
  await command('Page.navigate', { url: `${origin}/#/` })
  await waitFor("document.querySelector('.community-section') && document.querySelector('.community-banner a')", 'homepage WhatsApp community invitation')
  const communityLinks = await evaluate(`(()=>[...document.querySelectorAll('.community-banner a, .community-section a.button-community, .footer-community-link')].map(a=>({href:a.href,target:a.target,rel:a.rel,label:a.getAttribute('aria-label'),direction:a.closest('[dir]')?.getAttribute('dir')})))()`)
  if (communityLinks.length !== 3 || communityLinks.some((link) => link.href !== 'https://chat.whatsapp.com/G59zMmNWFcD20steVXYVvA' || link.target !== '_blank' || !link.rel.includes('noopener') || !link.rel.includes('noreferrer') || !link.label)) {
    throw new Error(`WhatsApp community CTA check failed: ${JSON.stringify(communityLinks)}`)
  }
  console.log('PASS desktop homepage, site-wide banner, footer, and exact accessible WhatsApp community links')
  await evaluate("document.querySelector('.language-toggle').click()", false)
  await waitFor("document.documentElement.lang === 'ur' && document.querySelector('.community-section [dir=rtl]')", 'Urdu community invitation')
  const urduCommunity = await evaluate("({heading:document.querySelector('#community-section-title')?.textContent.trim(),direction:document.querySelector('.community-panel')?.getAttribute('dir'),url:document.querySelector('.community-section a.button-community')?.href})")
  if (urduCommunity.direction !== 'rtl' || !urduCommunity.heading || urduCommunity.url !== 'https://chat.whatsapp.com/G59zMmNWFcD20steVXYVvA') throw new Error(`Urdu community invitation check failed: ${JSON.stringify(urduCommunity)}`)
  await evaluate("document.querySelector('.language-toggle').click()", false)
  await waitFor("document.documentElement.lang === 'en'", 'English community invitation')
  console.log('PASS Urdu and English community invitation language and RTL switching')
  await evaluate("document.querySelector('.language-toggle').focus()", false)
  await command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
  await command('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
  await waitFor("document.documentElement.lang === 'ur'", 'keyboard language toggle')
  await evaluate("document.querySelector('.language-toggle').focus()", false)
  await command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
  await command('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
  await waitFor("document.documentElement.lang === 'en'", 'keyboard language toggle reset')
  console.log('PASS keyboard activation of the language toggle')
  await waitFor("document.querySelector('.daily-featured-card')", 'Daily Guidance on homepage')
  const displayedDailyDate = await evaluate(`(()=>{
    const time=document.querySelector('.daily-featured-card time')
    const parts=new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Karachi',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date())
    const values=Object.fromEntries(parts.filter(part=>part.type!=='literal').map(part=>[part.type,part.value]))
    return {date:time?.dateTime,label:time?.textContent.trim(),expected:\`\${values.year}-\${values.month}-\${values.day}\`}
  })()`)
  if (displayedDailyDate.date !== displayedDailyDate.expected || !displayedDailyDate.label.includes('Asia/Karachi')) {
    throw new Error(`Daily Guidance date is not the current Asia/Karachi date: ${JSON.stringify(displayedDailyDate)}`)
  }
  console.log(`PASS Daily Guidance index includes all ${newRecords.length} new records and displays the Asia/Karachi date`)

  await command('Page.navigate', { url: `${origin}/?dua-failure-isolation-test` })
  await waitFor("document.querySelector('.site-header')", 'fresh app context for Dua fallback')
  await evaluate("window.__originalDuaFetch=window.fetch;window.fetch=(input,...args)=>String(input).includes('data/duas-in-salah.json')?Promise.reject(new TypeError('Injected Salah feed failure')):window.__originalDuaFetch(input,...args)", false)
  await evaluate("location.hash='#/duas'", false)
  await waitFor("document.querySelectorAll('.dua-card').length === 39 && document.querySelectorAll('[role=alert]').length > 0", 'general Duas with unavailable Salah feed')
  const fallbackDuas = await evaluate(`(()=>{
    const cards=[...document.querySelectorAll('.dua-card')]
    const ids=new Set(cards.map(card=>card.querySelector('[data-share-dua]')?.dataset.shareDua).filter(Boolean))
    return {cards:cards.length,uniqueDuas:ids.size,categories:document.querySelectorAll('.dua-category-section').length,warning:document.querySelector('[role=alert]')?.textContent.trim()}
  })()`)
  if (fallbackDuas.cards !== 39 || fallbackDuas.uniqueDuas !== 38 || fallbackDuas.categories !== 8 || !fallbackDuas.warning) {
    throw new Error(`General Dua fallback did not preserve available content: ${JSON.stringify(fallbackDuas)}`)
  }
  await evaluate("window.fetch=window.__originalDuaFetch;delete window.__originalDuaFetch", false)
  console.log('PASS general Dua catalog remains visible with an explicit Salah warning when its separate feed fails')

  const routeChecks = [
    ['#/surahs', '.directory-grid', 'Surah directory'],
    ['#/topics', '.topic-card', 'topic directory'],
    ['#/topic/worship-faith', '.topic-detail-heading', 'topic detail'],
    ['#/duas', '.duas-page-heading h1', 'Prophetic Duas'],
    ['#/purpose', '.purpose-hero h1', 'Purpose'],
    ['#/about', '.about-page h1', 'About'],
    ['#/dedication', '.dedication-page h1', 'Dedication'],
    ['#/surah/1', '.ahkam-card', 'Al-Fatihah'],
    ['#/surah/2', '.ahkam-card', 'Al-Baqarah'],
    ['#/surah/4', '.ahkam-card', 'An-Nisa']
  ]
  for (const [route, selector, label] of routeChecks) {
    await command('Page.navigate', { url: `${origin}/${route}` })
    await waitFor(`document.querySelector('${selector}')`, label)
  }
  console.log('PASS homepage navigation to Surah, topic, Dua, Purpose, About, and Dedication routes')

  const populatedFiles = (await readdir(join(root, 'data/ahkamat'))).filter((name) => /^surah-\d+\.json$/.test(name))
  const populatedSurahs = []
  for (const name of populatedFiles) {
    const source = JSON.parse(await readFile(join(root, 'data/ahkamat', name), 'utf8'))
    if (!source.ahkamat.length) continue
    const number = source.surahNumber
    await command('Page.navigate', { url: `${origin}/#/surah/${number}` })
    await waitFor(`document.querySelectorAll('.ahkam-card').length === ${source.ahkamat.length}`, `populated Surah ${number}`)
    populatedSurahs.push(number)
  }
  if (populatedSurahs.length !== 26) throw new Error(`Expected 26 populated Surahs, rendered ${populatedSurahs.length}`)
  console.log(`PASS all populated Surah routes render their expected card counts: ${populatedSurahs.join(', ')}`)

  await command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
  await command('Page.navigate', { url: `${origin}/#/` })
  await waitFor("document.querySelector('#mobile-menu-toggle')", 'mobile navigation button')
  await evaluate("document.querySelector('#mobile-menu-toggle').click()", false)
  await waitFor("document.querySelector('#mobile-menu-toggle')?.getAttribute('aria-expanded') === 'true' && getComputedStyle(document.querySelector('#main-nav')).display !== 'none'", 'expanded mobile navigation')
  await command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' })
  await command('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' })
  await waitFor("document.querySelector('#mobile-menu-toggle')?.getAttribute('aria-expanded') === 'false'", 'closed mobile navigation')
  console.log('PASS mobile navigation opens and Escape closes it')

  for (const number of [8, 45, ...requestedSurahNumbers]) {
    const source = JSON.parse(await readFile(join(root, `data/ahkamat/surah-${number}.json`), 'utf8'))
    const expected = source.ahkamat
    await command('Page.navigate', { url: `${origin}/#/surah/${number}` })
    await waitFor(`document.querySelectorAll('.ahkam-card').length === ${expected.length}`, `Surah ${number} cards`)
    const rendered = await evaluate(`(()=>{
      const cards=[...document.querySelectorAll('.ahkam-card')]
      return cards.map(card=>({
        id:card.id.replace('commandment-',''),
        ayahs:[...card.querySelectorAll('.ayah-block')].map(block=>({
          reference:block.querySelector('.ayah-heading .reference-chip')?.textContent.trim(),
          arabic:block.querySelector('.quran-text')?.textContent.trim(),
          arabicDirection:block.querySelector('.quran-text')?.getAttribute('dir'),
          urdu:block.querySelector('.translation-block[lang="ur"] p:last-child')?.textContent.trim(),
          urduDirection:block.querySelector('.translation-block[lang="ur"]')?.getAttribute('dir'),
          english:block.querySelector('.translation-block[lang="en"] p:last-child')?.textContent.trim(),
          englishDirection:block.querySelector('.translation-block[lang="en"]')?.getAttribute('dir')
        }))
      }))
    })()`)
    if (rendered.length !== expected.length) throw new Error(`Surah ${number}: expected ${expected.length} cards, got ${rendered.length}`)
    for (let i = 0; i < expected.length; i++) {
      const actual = rendered[i]
      const record = expected[i]
      if (actual.id !== record.id || actual.ayahs.length !== record.ayahs.length) throw new Error(`Surah ${number}: order or Ayah count mismatch at ${record.id}`)
      for (let j = 0; j < record.ayahs.length; j++) {
        const actualAyah = actual.ayahs[j]
        const expectedAyah = record.ayahs[j]
        if (!actualAyah.reference.includes(expectedAyah.reference) || actualAyah.arabic !== expectedAyah.arabic || actualAyah.urdu !== expectedAyah.urduMeaning || actualAyah.english !== expectedAyah.englishMeaning) {
          throw new Error(`Surah ${number}: rendered content differs at ${record.id} ${expectedAyah.reference}`)
        }
        if (actualAyah.arabicDirection !== 'rtl' || actualAyah.urduDirection !== 'rtl' || actualAyah.englishDirection !== 'ltr') {
          throw new Error(`Surah ${number}: incorrect text direction at ${expectedAyah.reference}`)
        }
        if (/\?{3,}/u.test(actualAyah.arabic) || /\?{3,}/u.test(actualAyah.urdu)) {
          throw new Error(`Surah ${number}: suspicious question-mark run at ${expectedAyah.reference}`)
        }
      }
    }
    console.log(`PASS desktop Surah ${number}: ${rendered.length} cards and ${rendered.reduce((n, c) => n + c.ayahs.length, 0)} complete RTL/LTR Ayah blocks render in source order`)
  }

  await command('Page.navigate', { url: `${origin}/#/surah/19` })
  await waitFor("document.getElementById('commandment-maryam-worship-allah-persevere-065')", 'Maryam before language switch')
  const englishContent = await evaluate(`(()=>{
    const card=document.getElementById('commandment-maryam-worship-allah-persevere-065')
    return {heading:card.querySelector('.ahkam-title')?.textContent.trim(),arabic:card.querySelector('.quran-text')?.textContent.trim(),urdu:card.querySelector('.translation-block[lang="ur"] p:last-child')?.textContent.trim(),english:card.querySelector('.translation-block[lang="en"] p:last-child')?.textContent.trim()}
  })()`)
  await evaluate("document.querySelector('.language-toggle').click()", false)
  await waitFor("document.documentElement.lang === 'ur' && document.getElementById('commandment-maryam-worship-allah-persevere-065')", 'Urdu Surah language switch')
  const urduContent = await evaluate(`(()=>{
    const card=document.getElementById('commandment-maryam-worship-allah-persevere-065')
    return {heading:card.querySelector('.ahkam-title')?.textContent.trim(),arabic:card.querySelector('.quran-text')?.textContent.trim(),urdu:card.querySelector('.translation-block[lang="ur"] p:last-child')?.textContent.trim(),english:card.querySelector('.translation-block[lang="en"] p:last-child')?.textContent.trim(),direction:document.documentElement.dir}
  })()`)
  if (urduContent.heading !== englishContent.heading || urduContent.arabic !== englishContent.arabic || urduContent.urdu !== englishContent.urdu || urduContent.english !== englishContent.english || urduContent.direction !== 'rtl') {
    throw new Error('Language switching changed commandment content or failed to set Urdu RTL direction')
  }
  await evaluate("document.querySelector('.language-toggle').click()", false)
  await waitFor("document.documentElement.lang === 'en'", 'English Surah language switch')
  console.log('PASS English/Urdu switching preserves the new Ayah text and sets Urdu RTL layout')

  await command('Page.navigate', { url: `${origin}/#/surah/19` })
  await waitFor("document.getElementById('commandment-maryam-worship-allah-persevere-065')", 'new Surah share-card entry')
  await evaluate("document.querySelector('[data-share-commandment=\\\"maryam-worship-allah-persevere-065\\\"]').click()", false)
  await waitFor("document.querySelector('#share-card-preview')?.complete && document.querySelector('#share-card-preview')?.naturalWidth > 0", 'Unicode share card image')
  console.log('PASS shareable card image renders for a new Ayah with Arabic and Urdu content')
  await evaluate("document.querySelector('#share-card-modal .share-modal-close')?.click()", false)

  await command('Page.navigate', { url: `${origin}/#/search` })
  await waitFor("document.getElementById('commandment-search-input')", 'commandment search')
  for (const { surahNumber, commandment } of newRecords) {
    const queries = [
      ['Arabic', commandment.ayahs[0].arabic.split(/\s+/u).slice(0, 2).join(' ')],
      ['Urdu', commandment.topicUrdu.split(/\s+/u).slice(0, 3).join(' ')],
      ['English', commandment.ayahs[0].englishMeaning.split(/\s+/u).slice(0, 3).join(' ')]
    ]
    for (const [language, query] of queries) {
      await evaluate(`(()=>{
        const input=document.getElementById('commandment-search-input')
        input.value=${JSON.stringify(query)}
        input.dispatchEvent(new Event('input',{bubbles:true}))
      })()`, false)
      await waitFor(`document.getElementById('commandment-${commandment.id}')`, `Surah ${surahNumber} ${language} search`)
    }
  }
  console.log(`PASS all ${newRecords.length} new records are searchable in Arabic, Urdu, and English`)

  const topicData = JSON.parse(await readFile(join(root, 'data/topics.json'), 'utf8'))
  const topicsWithNewMappings = topicData.topics
    .map((topic) => ({ topic, links: topic.commandments.filter((link) => newRecordIds.has(link.id)) }))
    .filter(({ links }) => links.length)
  await command('Page.navigate', { url: `${origin}/#/topics` })
  await waitFor(`document.querySelectorAll('.topic-card').length === ${topicData.topics.length}`, 'topic directory')
  const renderedTopicCounts = await evaluate(`([...document.querySelectorAll('.topic-card')].map(card=>card.querySelector('.topic-card-count')?.textContent.trim()))`)
  if (renderedTopicCounts.length !== topicData.topics.length || renderedTopicCounts.some((count, index) => !count.startsWith(String(topicData.topics[index].commandments.length)))) {
    throw new Error(`Topic directory counts differ from topic mappings: ${JSON.stringify(renderedTopicCounts)}`)
  }
  for (const { topic, links } of topicsWithNewMappings) {
    await command('Page.navigate', { url: `${origin}/#/topic/${encodeURIComponent(topic.id)}` })
    const expectedIds = links.map((link) => link.id)
    await waitFor(`${JSON.stringify(expectedIds)}.every(id=>document.getElementById('commandment-'+id))`, `new entries in topic ${topic.id}`)
    const renderedLinks = await evaluate(`(${JSON.stringify(expectedIds)}).map(id=>{
      const card=document.getElementById('commandment-'+id)
      return {id,source:card?.closest('.topic-entry')?.querySelector('.topic-source > span')?.textContent.trim(),surahHref:card?.closest('.topic-entry')?.querySelector('.topic-source a')?.getAttribute('href')}
    })`)
    for (const link of renderedLinks) {
      const record = newRecords.find(({ commandment }) => commandment.id === link.id)
      const expectedReferences = record.commandment.ayahs.map((ayah) => ayah.reference).join(' · ')
      if (link.source !== expectedReferences || !link.surahHref.includes(`/surah/${record.surahNumber}`)) {
        throw new Error(`Topic detail source mismatch for ${link.id}: ${JSON.stringify(link)}`)
      }
    }
  }
  console.log(`PASS topic directory counts and all new mapped entries in ${topicsWithNewMappings.length} topic detail pages`)

  for (const width of [320, 375, 390, 430, 768, 1024, 1440]) {
    const mobile = width <= 430
    await command('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile })
    for (const number of [8, 45, ...requestedSurahNumbers]) {
      await command('Page.navigate', { url: `${origin}/#/surah/${number}` })
      await waitFor(`document.querySelectorAll('.ahkam-card').length > 0`, `Surah ${number} at ${width}px`)
      const layout = await evaluate(`(()=>({cards:document.querySelectorAll('.ahkam-card').length,width:innerWidth,scrollWidth:document.documentElement.scrollWidth,arabic:getComputedStyle(document.querySelector('.quran-text')).direction,urdu:getComputedStyle(document.querySelector('.translation-block[lang="ur"]')).direction,overflow:[...document.querySelectorAll('body *')].map(e=>({tag:e.tagName,cls:typeof e.className==='string'?e.className:'',id:e.id,left:Math.round(e.getBoundingClientRect().left),right:Math.round(e.getBoundingClientRect().right),width:Math.round(e.getBoundingClientRect().width)})).filter(e=>e.right>innerWidth+1||e.left< -1).slice(0,8)}))()`)
      if (layout.cards === 0 || layout.scrollWidth > layout.width || layout.arabic !== 'rtl' || layout.urdu !== 'rtl') throw new Error(`Surah ${number} layout failed at ${width}px: ${JSON.stringify(layout)}`)
    }
    console.log(`PASS all target Surah layouts at ${width}px: no horizontal overflow, Arabic and Urdu RTL`)
  }
  const responsiveRoutes = [
    ['#/', '.daily-featured-card', 'home and Daily Guidance'],
    ['#/surahs', '.directory-grid', 'Surah directory'],
    ['#/surah/8', '.ahkam-card', 'Al-Anfal'],
    ['#/surah/45', '.ahkam-card', 'Al-Jathiyah'],
    ...requestedSurahNumbers.map((number) => [`#/surah/${number}`, '.ahkam-card', `Surah ${number}`]),
    ['#/topics', '.topic-card', 'topic directory'],
    ['#/topic/worship-faith', '.topic-detail-heading', 'topic detail'],
    ['#/duas', '.duas-page-heading h1', 'Duas'],
    ['#/duas-in-salah', '.salah-position-section', 'Duas in Salah'],
    ['#/duas-in-salah/3', '.salah-dua-card', 'Salah position detail'],
    ['#/search?q=worship', '.commandment-search-results', 'search'],
    ['#/dedication', '.dedication-page h1', 'Dedication'],
    ['#/purpose', '.purpose-hero h1', 'Purpose'],
    ['#/about', '.about-page h1', 'About']
  ]
  for (const width of [320, 375, 390, 768, 1024, 1440]) {
    await command('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 })
    for (const [route, selector, label] of responsiveRoutes) {
      await command('Page.navigate', { url: `${origin}/${route}` })
      await waitFor(`document.querySelector('${selector}')`, `${label} at ${width}px`)
      const layout = await evaluate('({width:innerWidth,scrollWidth:document.documentElement.scrollWidth})')
      if (layout.scrollWidth > layout.width) throw new Error(`${label} overflows at ${width}px: ${JSON.stringify(layout)}`)
    }
    console.log(`PASS all requested page routes at ${width}px without horizontal overflow`)
  }
  if (consoleErrors.length || runtimeErrors.length || failedRequests.some((request) => !request.canceled)) {
    throw new Error(`Browser errors: ${JSON.stringify({ consoleErrors, runtimeErrors, failedRequests: failedRequests.filter((request) => !request.canceled) })}`)
  }
  console.log(`PASS browser diagnostics: no console/runtime errors or failed requests (${failedRequests.length} canceled navigations ignored)`)
} finally {
  await command('Emulation.clearDeviceMetricsOverride').catch(() => {})
  socket.close()
}
