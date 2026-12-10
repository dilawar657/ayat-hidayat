import { readFile, writeFile } from 'node:fs/promises'

const endpoint = process.env.PWA_CDP_URL || 'http://127.0.0.1:9334'
const targets = await (await fetch(`${endpoint}/json/list`)).json()
const page = targets.find((target) => target.type === 'page' && target.url.startsWith('http://127.0.0.1:8765/'))
if (!page) throw new Error('Open the local site in headless Chrome with remote debugging port 9334 first.')

const socket = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject })
let commandId = 0
const pending = new Map()
const consoleErrors = []
const runtimeErrors = []
const failedResponses = []
const failedRequests = []
const requestUrls = new Map()
let expectedOfflineNetworkErrors = 0
let offlineTestStarted = false
let offlineMode = false
socket.onmessage = ({ data }) => {
  const message = JSON.parse(data)
  if (message.method === 'Runtime.exceptionThrown') runtimeErrors.push(message.params.exceptionDetails.text)
  if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
    if (offlineTestStarted && message.params.entry.text.includes('net::ERR_INTERNET_DISCONNECTED')) {
      expectedOfflineNetworkErrors += 1
    } else {
      consoleErrors.push(message.params.entry.text)
    }
  }
  if (message.method === 'Network.requestWillBeSent') {
    requestUrls.set(message.params.requestId, message.params.request.url)
  }
  if (message.method === 'Network.responseReceived' && message.params.response.status >= 400 &&
      !message.params.response.url.endsWith('/data/missing-pwa-test.json')) {
    failedResponses.push({ url: message.params.response.url, status: message.params.response.status })
  }
  if (message.method === 'Network.loadingFailed' && !offlineMode && !message.params.canceled) {
    const url = requestUrls.get(message.params.requestId) || ''
    if (!url.endsWith('/data/missing-pwa-test.json')) {
      failedRequests.push({ url, error: message.params.errorText })
    }
  }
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
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

try {
  await command('Runtime.enable')
  await command('Log.enable')
  await command('Network.enable')
  await command('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1, connectionType: 'wifi' })
  await command('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })

  const manifest = await evaluate("(async()=>{const r=await fetch('manifest.webmanifest');const m=await r.json();return {name:m.name,display:m.display,start:m.start_url,icons:await Promise.all(m.icons.map(async i=>({src:i.src,ok:(await fetch(i.src)).ok})))}})()")
  if (manifest.display !== 'standalone' || manifest.icons.length < 3 || manifest.icons.some((icon) => !icon.ok)) throw new Error('Manifest or icon validation failed.')
  console.log(`PASS manifest: ${manifest.display}; ${manifest.icons.length} icons load`)
  const installability = await command('Page.getAppManifest')
  console.log(`Chrome manifest diagnostics: ${JSON.stringify(installability.errors || [])}`)

  const ready = await evaluate("(async()=>{const r=await navigator.serviceWorker.ready;return {scope:r.scope,state:r.active?.state,controller:Boolean(navigator.serviceWorker.controller)}})()")
  if (ready.state !== 'activated') throw new Error(`Service worker is not active: ${JSON.stringify(ready)}`)
  console.log(`PASS service worker active at ${ready.scope}`)
  const shellAssets = await evaluate("(async()=>{const keys=await caches.keys();const key=keys.find(name=>/^ayat-shell-[a-f0-9]{16}$/.test(name));return key?await (await caches.open(key)).keys().then(requests=>requests.map(request=>new URL(request.url).pathname)):[]})()")
  const missingShellAssets = ['vendor/pdfmake.min.js', 'vendor/fonts-vfs.js']
    .filter((path) => !shellAssets.includes(new URL(path, ready.scope).pathname))
  if (missingShellAssets.length) throw new Error(`PDF export assets are missing from the app shell cache: ${missingShellAssets.join(', ')}`)
  console.log('PASS offline app shell caches the PDF engine and Arabic/Urdu font data')

  await evaluate("document.querySelector('#pwa-download').click()", false)
  await waitFor("document.querySelector('#pwa-status')?.textContent.includes('Offline reading is ready') || document.querySelector('#pwa-status')?.textContent.includes('Download paused:')", 'offline package download', 120000)
  const offlineText = await evaluate("document.querySelector('#pwa-status')?.textContent || ''")
  if (offlineText.includes('Download paused:')) throw new Error(offlineText)
  const offline = await evaluate("(async()=>{const ks=await caches.keys();const k=ks.find(x=>/^ayat-offline-[a-f0-9]{16}$/.test(x));return {text:document.querySelector('#pwa-status').textContent,urls:k?await (await caches.open(k)).keys().then(x=>x.map(r=>r.url)):[],active:(await navigator.serviceWorker.getRegistration()).active.state}})()")
  const offlineManifest = JSON.parse(await readFile(new URL('../data/offline-manifest.json', import.meta.url), 'utf8'))
  const cachedPaths = new Set(offline.urls.map((url) => new URL(url).pathname))
  const missingFiles = offlineManifest.files
    .map((path) => new URL(path, ready.scope).pathname)
    .filter((path) => !cachedPaths.has(path))
  const cachedSurahCount = [...cachedPaths].filter((path) => /\/data\/ahkamat\/surah-\d+\.json$/u.test(path)).length
  const requiredIndexes = ['data/surahs.json', 'data/duas.json', 'data/duas-in-salah.json', 'data/topics.json', 'data/daily-guidance-index.json']
  const missingIndexes = requiredIndexes.filter((path) => !cachedPaths.has(new URL(path, ready.scope).pathname))
  if (offline.urls.length !== offlineManifest.files.length || cachedSurahCount !== 114 || missingFiles.length || missingIndexes.length) {
    throw new Error(`Offline cache coverage mismatch: ${JSON.stringify({ cached: offline.urls.length, manifest: offlineManifest.files.length, cachedSurahs: cachedSurahCount, missingFiles, missingIndexes })}`)
  }
  console.log(`PASS user-triggered offline download: ${offline.urls.length} files cached, all 114 Surahs and required indexes present`)

  const activeVersion = await evaluate("(async()=>{const r=await navigator.serviceWorker.ready;const c=await caches.open('ayat-offline-state-v1');return (await (await c.match(new URL('__offline_active__',r.scope).href)).text()).trim()})()")
  const manifestPath = new URL('../data/offline-manifest.json', import.meta.url)
  const originalManifest = await readFile(manifestPath)
  try {
    const manifest = JSON.parse(originalManifest)
    if (activeVersion !== manifest.version) throw new Error('The active offline package does not match the deployed manifest before update testing.')
    manifest.version = '1111111111111111'
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    const synced = await evaluate("new Promise(resolve=>{const ch=new MessageChannel();ch.port1.onmessage=e=>{if(e.data.type==='SYNC_COMPLETE')resolve(e.data.version);if(e.data.type==='SYNC_FAILED')resolve('failed')};const w=navigator.serviceWorker.controller;w.postMessage({type:'SYNC_OFFLINE_IF_PRESENT'},[ch.port2])})")
    if (synced !== manifest.version) throw new Error(`Automatic content sync did not activate the new package: ${synced}`)
    console.log('PASS automatic content sync switches to a fully validated new package')

    const retryVersion = '3333333333333333'
    manifest.version = retryVersion
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    await evaluate(`(async()=>{
      const registration=await navigator.serviceWorker.ready
      const cache=await caches.open('ayat-offline-${retryVersion}')
      await cache.put(new URL('data/duas-in-salah.json',registration.scope),new Response('{"positions":[]}',{headers:{'Content-Type':'application/json'}}))
    })()`)
    await evaluate("document.querySelector('#pwa-download').click()", false)
    await waitFor("document.querySelector('#pwa-status')?.textContent.includes('Offline reading is ready') || document.querySelector('#pwa-status')?.textContent.includes('Download paused:')", 'corrupted staged Salah data retry', 120000)
    const recovered = await evaluate(`(async()=>{
      const registration=await navigator.serviceWorker.ready
      const state=await caches.open('ayat-offline-state-v1')
      const active=await state.match(new URL('__offline_active__',registration.scope))
      const version=active?await active.text():''
      const cache=await caches.open('ayat-offline-${retryVersion}')
      const response=await cache.match(new URL('data/duas-in-salah.json',registration.scope))
      const data=response?await response.json():null
      return {version,status:document.querySelector('#pwa-status')?.textContent||'',positions:data?.positions?.length,supplications:data?.positions?.reduce((count,position)=>count+position.supplications.length,0)}
    })()`)
    if (recovered.status.includes('Download paused:') || recovered.version !== retryVersion ||
        recovered.positions !== 7 || recovered.supplications !== 9) {
      throw new Error(`Retry did not replace invalid staged Salah JSON with the valid response: ${JSON.stringify(recovered)}`)
    }
    console.log('PASS retry rejects corrupted staged Salah JSON, refetches the valid file, and activates all 9 supplications')

    manifest.version = '2222222222222222'
    manifest.files = [...manifest.files, 'data/missing-pwa-test.json']
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    await evaluate("document.querySelector('#pwa-download').click()", false)
    await waitFor("document.querySelector('#pwa-status')?.textContent.includes('Download paused:')", 'failed package validation', 120000)
    const preservedVersion = await evaluate("(async()=>{const r=await navigator.serviceWorker.ready;const c=await caches.open('ayat-offline-state-v1');const v=await c.match(new URL('__offline_active__',r.scope));return v?await v.text():''})()")
    if (preservedVersion !== retryVersion) throw new Error('A failed package update replaced the previously active offline content.')
    console.log('PASS failed package update preserves the previously active offline content')
  } finally {
    await writeFile(manifestPath, originalManifest)
  }

  const workerPath = new URL('../sw.js', import.meta.url)
  const originalWorker = await readFile(workerPath)
  try {
    const workerSource = originalWorker.toString('utf8')
    const changedWorker = workerSource.replace(/const BUILD_ID = '[a-f0-9]{16}'/, "const BUILD_ID = 'abcdef0123456789'")
    if (changedWorker === workerSource) throw new Error('Could not prepare a test deployment version.')
    await writeFile(workerPath, changedWorker)
    await command('Page.navigate', { url: 'http://127.0.0.1:8765/#/surahs' })
    await waitFor("location.hash === '#/surahs' && document.querySelector('.directory-grid')", 'route before app update')
    const oldTimeOrigin = await evaluate('performance.timeOrigin')
    await evaluate("navigator.serviceWorker.getRegistration().then(r=>r.update())")
    await waitFor("navigator.serviceWorker.getRegistration().then(r=>r.waiting && !document.querySelector('#pwa-update').hidden)", 'waiting app update')
    await evaluate("document.querySelector('#pwa-update').click()", false)
    await waitFor(`performance.timeOrigin > ${oldTimeOrigin}`, 'user-approved app update reload')
    const updatedRoute = await evaluate('location.hash')
    if (updatedRoute !== '#/surahs') throw new Error(`App update did not preserve the current route: ${updatedRoute}`)
    console.log('PASS app update notification and Update Now preserve the current route')
  } finally {
    await writeFile(workerPath, originalWorker)
  }

  offlineTestStarted = true
  offlineMode = true
  await command('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0, connectionType: 'none' })
  for (const [number, expectedCards] of [[2, 18], [52, 4], [58, 8]]) {
    await command('Page.navigate', { url: `http://127.0.0.1:8765/#/surah/${number}` })
    await waitFor(`document.querySelectorAll('.ahkam-card').length === ${expectedCards}`, `offline Surah ${number}`)
    console.log(`PASS offline Surah ${number}: ${expectedCards} commandment cards render`)
  }
  for (const [number, expectedCards] of [[90, 5], [94, 2], [97, 2], [102, 2]]) {
    await command('Page.navigate', { url: `http://127.0.0.1:8765/#/surah/${number}` })
    await waitFor(`document.querySelectorAll('.ahkam-card').length === ${expectedCards}`, `offline Surah ${number}`)
    console.log(`PASS offline Surah ${number}: ${expectedCards} commandment cards render`)
  }
  const offlinePdf = await evaluate("(async()=>{const collection=await window.AyatExport.resolveCollection('surah:90');const blob=await window.AyatExport.generateCollectionPdfBlob(collection);return {size:blob.size,type:blob.type,entries:collection.entries.length}})()")
  if (offlinePdf.type !== 'application/pdf' || !offlinePdf.size || offlinePdf.entries !== 5) throw new Error(`Offline PDF export failed: ${JSON.stringify(offlinePdf)}`)
  console.log(`PASS offline Surah 90 PDF export: ${offlinePdf.entries} entries, ${offlinePdf.size} bytes`)

  await command('Page.navigate', { url: 'http://127.0.0.1:8765/#/duas' })
  const dua = await waitFor("document.querySelector('.duas-page-heading h1')?.textContent.trim()", 'offline Dua catalog')
  if (!dua) throw new Error('Dua catalog did not render offline.')
  console.log('PASS offline Prophetic Duas page renders')

  await command('Page.navigate', { url: 'http://127.0.0.1:8765/#/duas-in-salah' })
  await waitFor("document.querySelectorAll('.salah-position-section').length === 7 && document.querySelectorAll('.salah-dua-card').length === 9", 'offline Duas in Salah')
  const salah = await evaluate("document.querySelectorAll('.salah-dua-card').length")
  if (salah !== 9) throw new Error(`Expected 7 Salah positions and 9 supplications offline, found ${salah}`)
  console.log('PASS offline Duas in Salah page renders all 7 positions and 9 supplications')

  await command('Page.navigate', { url: 'http://127.0.0.1:8765/#/topics' })
  const topics = await waitFor("document.querySelectorAll('.topic-card').length", 'offline topic directory')
  if (topics !== 12) throw new Error(`Expected 12 topics offline, found ${topics}`)
  for (const [topicId, recordIds] of [
    ['worship-faith', ['sharh-strive-in-devotion-to-rabb-007-008', 'qadr-quran-revelation-001']],
    ['business-wealth-trade', ['takathur-competition-worldly-increase-001-002']],
    ['charity-helping', ['balad-free-a-slave-013', 'balad-feed-orphan-near-of-kin-014-015', 'balad-feed-poor-person-in-distress-014-016']],
    ['patience-gratitude', ['sharh-hardship-ease-005-006', 'balad-humanity-created-in-hardship-004']]
  ]) {
    await command('Page.navigate', { url: `http://127.0.0.1:8765/#/topic/${topicId}` })
    await waitFor(`${JSON.stringify(recordIds)}.every(id=>document.getElementById('commandment-'+id))`, `offline topic ${topicId} entries`)
  }
  console.log('PASS offline topic directory and new Quran mappings render')

  await command('Page.navigate', { url: 'http://127.0.0.1:8765/#/search?q=52%3A48' })
  await waitFor("document.getElementById('commandment-tur-glorify-lord-when-rising-048')", 'offline search for new Surah content')
  const search = await evaluate("document.querySelectorAll('.commandment-search-result').length")
  if (search < 1) throw new Error('Offline search returned no results for the new Surah data.')
  await command('Page.navigate', { url: 'http://127.0.0.1:8765/#/search?q=90%3A13' })
  await waitFor("document.getElementById('commandment-balad-free-a-slave-013')", 'offline search for new Al-Balad content')
  console.log(`PASS offline search finds existing and new Surah content (${search} existing result; Al-Balad 90:13 found)`)

  await command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
  for (const [route, selector, label] of [
    ['#/surah/52', '.ahkam-card', 'mobile Surah 52'],
    ['#/surah/58', '.ahkam-card', 'mobile Surah 58'],
    ['#/duas-in-salah', '.salah-dua-card', 'mobile Duas in Salah']
  ]) {
    await command('Page.navigate', { url: `http://127.0.0.1:8765/${route}` })
    await waitFor(`document.querySelector('${selector}')`, label)
    const layout = await evaluate('({width:innerWidth,scrollWidth:document.documentElement.scrollWidth})')
    if (layout.scrollWidth > layout.width) throw new Error(`${label} overflows at mobile width: ${JSON.stringify(layout)}`)
  }
  const mobileSalahCount = await evaluate("document.querySelectorAll('.salah-dua-card').length")
  if (mobileSalahCount !== 9) throw new Error(`Expected 9 mobile Salah supplications, found ${mobileSalahCount}`)
  console.log('PASS mobile offline Surah 52, Surah 58, and all 9 Salah supplications render without overflow')

  await command('Page.navigate', { url: 'http://127.0.0.1:8765/#/' })
  const daily = await waitFor("document.querySelector('.daily-featured-card')", 'offline Daily Guidance')
  if (!daily) throw new Error('Daily Guidance card did not render offline.')
  console.log('PASS offline Daily Guidance renders')

  await command('Page.reload', { ignoreCache: true })
  await waitFor("document.querySelector('#app')?.textContent.length > 100", 'offline shell reload')
  console.log('PASS offline shell reload')

  await command('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1, connectionType: 'wifi' })
  offlineMode = false
  if (consoleErrors.length || runtimeErrors.length || failedResponses.length || failedRequests.length) {
    throw new Error(`Browser diagnostics found errors: ${JSON.stringify({ consoleErrors, runtimeErrors, failedResponses, failedRequests })}`)
  }
  console.log(`PASS browser diagnostics: no missing resources or JavaScript exceptions (${expectedOfflineNetworkErrors} expected offline network fallbacks)`)
  console.log('Browser integration checks passed.')
} finally {
  offlineMode = false
  await command('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1, connectionType: 'wifi' }).catch(() => {})
  socket.close()
}
