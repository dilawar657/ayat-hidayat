const BUILD_ID = '2514782ebbda95e7'
const SHELL_CACHE = `ayat-shell-${BUILD_ID}`
const STATE_CACHE = 'ayat-offline-state-v1'
const ACTIVE_KEY = new URL('__offline_active__', self.registration.scope).href
const OFFLINE_MANIFEST_URL = new URL('data/offline-manifest.json', self.registration.scope).href
const SHELL_FILES = [
  './', 'index.html', 'styles.css', 'app.js', 'pwa-client.js', 'manifest.webmanifest',
  'favicon.svg', 'icons/ayat-icon-192.svg', 'icons/ayat-icon-512.svg', 'icons/ayat-icon-maskable.svg',
  'vendor/pdfmake.min.js', 'vendor/fonts-vfs.js'
]

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE)
    await cache.addAll(SHELL_FILES.map((path) => new URL(path, self.registration.scope).href))
    if (!self.registration.active) await self.skipWaiting()
  })())
})

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys()
    await Promise.all(keys.filter((key) => key.startsWith('ayat-shell-') && key !== SHELL_CACHE).map((key) => caches.delete(key)))
    await self.clients.claim()
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    clients.forEach((client) => client.postMessage({ type: 'APP_UPDATED', buildId: BUILD_ID }))
  })())
})

async function activePackageCache() {
  const state = await caches.open(STATE_CACHE)
  const active = await state.match(ACTIVE_KEY)
  if (!active) return null
  const version = (await active.text()).trim()
  return version ? caches.open(`ayat-offline-${version}`) : null
}

function isJsonRequest(url) {
  return url.pathname.endsWith('.json')
}

async function validJsonResponse(response) {
  if (!response || !response.ok) return false
  try { await response.clone().json(); return true } catch { return false }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasTextFields(value, fields) {
  return isRecord(value) && fields.every((field) => typeof value[field] === 'string' && value[field].trim())
}

function salahDataValidationError(data) {
  if (!isRecord(data) ||
      !hasTextFields(data.title, ['en', 'ur', 'ar']) ||
      !hasTextFields(data.sourceNote, ['en', 'ur']) ||
      !Array.isArray(data.positions) ||
      data.positions.length !== 7) return 'expected a titled catalog containing seven ordered positions'

  const supplicationIds = new Set()
  let supplicationCount = 0
  for (const [index, position] of data.positions.entries()) {
    if (!isRecord(position) ||
        position.number !== index + 1 ||
        !hasTextFields(position.title, ['en', 'ur', 'ar']) ||
        !hasTextFields(position.timing, ['en', 'ur']) ||
        !Array.isArray(position.supplications) ||
        !position.supplications.length) return `position ${index + 1} is incomplete`

    for (const supplication of position.supplications) {
      if (!isRecord(supplication) ||
          !hasTextFields(supplication, ['id', 'arabic', 'transliteration', 'english', 'urdu', 'classification']) ||
          !hasTextFields(supplication.context, ['en', 'ur']) ||
          !Array.isArray(supplication.references) ||
          !supplication.references.length ||
          supplication.references.some((reference) =>
            !hasTextFields(reference, ['collection', 'number']) ||
            (reference.url !== undefined && (typeof reference.url !== 'string' || !reference.url.trim())),
          ) ||
          !(supplication.option === null || hasTextFields(supplication.option, ['en', 'ur'])) ||
          supplicationIds.has(supplication.id)) return `supplication data or references are incomplete in position ${index + 1}`

      supplicationIds.add(supplication.id)
      supplicationCount += 1
    }
  }
  return supplicationCount === 9 ? '' : `expected nine unique supplications, found ${supplicationCount}`
}

function isValidDuasInSalah(data) {
  return salahDataValidationError(data) === ''
}

function isValidDuaCatalog(data) {
  if (!isRecord(data) || !Array.isArray(data.categories) || !data.categories.length || !Array.isArray(data.duas)) return false
  const duaIds = new Set()
  for (const dua of data.duas) {
    if (!isRecord(dua) ||
        !hasTextFields(dua, ['id', 'title', 'arabic', 'transliteration', 'urdu', 'english']) ||
        !hasTextFields(dua.context, ['en', 'ur']) ||
        !Array.isArray(dua.references) || !dua.references.length ||
        dua.references.some((reference) =>
          !hasTextFields(reference, ['collection', 'number']) ||
          (reference.url !== undefined && (typeof reference.url !== 'string' || !reference.url.trim())),
        ) ||
        !Array.isArray(dua.classification) || !dua.classification.length ||
        dua.classification.some((item) => typeof item !== 'string' || !item.trim()) ||
        duaIds.has(dua.id)) return false
    duaIds.add(dua.id)
  }

  const categoryIds = new Set()
  return data.categories.every((category) => {
    if (!isRecord(category) ||
        !hasTextFields(category.title, ['en', 'ur']) ||
        !hasTextFields(category.description, ['en', 'ur']) ||
        !hasTextFields(category, ['id', 'arabicTitle']) ||
        !Array.isArray(category.duaIds) || !category.duaIds.length ||
        categoryIds.has(category.id)) return false
    categoryIds.add(category.id)
    const referencedIds = new Set()
    return category.duaIds.every((id) => {
      if (typeof id !== 'string' || !id.trim() || referencedIds.has(id)) return false
      referencedIds.add(id)
      return true
    })
  })
}

async function validateDuaCatalogRelationships(cache) {
  const duaResponse = await cache.match(new URL('data/duas.json', self.registration.scope).href)
  const salahResponse = await cache.match(new URL('data/duas-in-salah.json', self.registration.scope).href)
  if (!await validJsonResponse(duaResponse) || !await validJsonResponse(salahResponse)) return false
  const [duas, salah] = await Promise.all([duaResponse.json(), salahResponse.json()])
  if (!isValidDuaCatalog(duas) || !isValidDuasInSalah(salah)) return false

  const generalIds = new Set(duas.duas.map((dua) => dua.id))
  const salahIds = new Set(salah.positions.flatMap((position) => position.supplications.map((dua) => dua.id)))
  if ([...salahIds].some((id) => generalIds.has(id))) return false

  const categoryIds = new Set()
  for (const category of duas.categories) {
    if (categoryIds.has(category.id)) return false
    categoryIds.add(category.id)
    const availableIds = category.id === 'duas-in-salah' ? salahIds : generalIds
    if (category.duaIds.some((id) => !availableIds.has(id))) return false
  }
  const salahCategory = duas.categories.find((category) => category.id === 'duas-in-salah')
  return Boolean(salahCategory &&
    salahCategory.duaIds.length === salahIds.size &&
    salahCategory.duaIds.every((id) => salahIds.has(id)))
}

async function contentValidationFailure(response, path) {
  if (!response) return 'no cached response was available'
  if (!response.ok) return `HTTP ${response.status}`
  try { await response.clone().json() } catch { return 'response is not valid JSON' }
  if (path === 'data/duas-in-salah.json') {
    const data = await response.clone().json()
    return `unsupported content shape: ${salahDataValidationError(data)}`
  }
  return 'unsupported content shape'
}

async function validateContentFile(path, response) {
  if (!await validJsonResponse(response)) return false
  let data
  try { data = await response.clone().json() } catch { return false }
  if (path === 'data/surahs.json') return Array.isArray(data) && data.length === 114
  if (path === 'data/duas.json') return isValidDuaCatalog(data)
  if (path === 'data/duas-in-salah.json') return isValidDuasInSalah(data)
  if (path === 'data/topics.json') return Array.isArray(data.topics) && data.topics.length === 12
  if (path === 'data/daily-guidance-index.json') return data.version === 1 && Array.isArray(data.records)
  const match = path.match(/^data\/ahkamat\/surah-(\d+)\.json$/)
  if (match) return Number(data.surahNumber) === Number(match[1]) && Array.isArray(data.ahkamat)
  return false
}

self.addEventListener('fetch', (event) => {
  const request = event.request
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== self.location.origin) return

  if (request.mode === 'navigate') {
    event.respondWith(fetch(request, { cache: 'no-store' }).catch(async () => {
      const shell = await caches.open(SHELL_CACHE)
      return (await shell.match(new URL('index.html', self.registration.scope))) || Response.error()
    }))
    return
  }

  if (isJsonRequest(url)) {
    event.respondWith((async () => {
      try {
        const response = await fetch(request, { cache: 'no-store' })
        if (await validJsonResponse(response)) {
          const shell = await caches.open(SHELL_CACHE)
          await shell.put(request, response.clone())
          return response
        }
        const offline = await activePackageCache()
        return (await offline?.match(request)) || response
      } catch {
        const offline = await activePackageCache()
        const shell = await caches.open(SHELL_CACHE)
        return (await offline?.match(request)) || (await shell.match(request)) || Response.error()
      }
    })())
    return
  }

  event.respondWith((async () => {
    const shell = await caches.open(SHELL_CACHE)
    const cached = await shell.match(request)
    if (cached) return cached
    try {
      const response = await fetch(request)
      if (response.ok && url.pathname.startsWith(new URL(self.registration.scope).pathname)) await shell.put(request, response.clone())
      return response
    } catch { return Response.error() }
  })())
})

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') { self.skipWaiting(); return }
  if (event.data?.type === 'GET_OFFLINE_STATUS') {
    event.waitUntil((async () => {
      const state = await caches.open(STATE_CACHE)
      const active = await state.match(ACTIVE_KEY)
      const version = active ? (await active.text()).trim() : ''
      const cache = version ? await caches.open(`ayat-offline-${version}`) : null
      event.ports[0]?.postMessage({ type: 'OFFLINE_STATUS', available: Boolean(version), count: cache ? (await cache.keys()).length : 0 })
    })())
    return
  }
  const manualDownload = event.data?.type === 'DOWNLOAD_OFFLINE_CONTENT'
  if (!manualDownload && event.data?.type !== 'SYNC_OFFLINE_IF_PRESENT') return
  const port = event.ports[0]
  event.waitUntil((async () => {
    let stageName = null
    try {
      const response = await fetch(OFFLINE_MANIFEST_URL, { cache: 'no-store' })
      if (!(await validJsonResponse(response))) throw new Error('Offline content manifest is unavailable or invalid.')
      const manifest = await response.json()
      if (!/^[a-f0-9]{16}$/.test(manifest.version) || !Array.isArray(manifest.files) || manifest.files.length < 118) throw new Error('Offline content manifest failed validation.')
      const state = await caches.open(STATE_CACHE)
      const activeResponse = await state.match(ACTIVE_KEY)
      const activeVersion = activeResponse ? (await activeResponse.text()).trim() : ''
      if (!manualDownload && !activeVersion) return
      if (activeVersion === manifest.version) {
        port?.postMessage({ type: 'COMPLETE', total: manifest.files.length, version: manifest.version })
        return
      }

      stageName = `ayat-offline-${manifest.version}`
      const cache = await caches.open(stageName)
      const total = manifest.files.length
      let complete = 0
      for (const path of manifest.files) {
        const url = new URL(path, self.registration.scope).href
        let cached = await cache.match(url)
        if (!await validateContentFile(path, cached)) {
          if (cached) await cache.delete(url)
          const fileResponse = await fetch(url, { cache: 'no-store' })
          if (!await validateContentFile(path, fileResponse)) {
            const reason = await contentValidationFailure(fileResponse, path)
            throw new Error(`Could not validate ${path}: ${reason}`)
          }
          cached = fileResponse.clone()
          await cache.put(url, cached)
        }
        complete += 1
        port?.postMessage({ type: manualDownload ? 'PROGRESS' : 'SYNC_PROGRESS', complete, total, file: path })
      }

      const written = await caches.open(stageName)
      for (const path of manifest.files) {
        const cached = await written.match(new URL(path, self.registration.scope).href)
        if (!await validateContentFile(path, cached)) {
          const reason = await contentValidationFailure(cached, path)
          throw new Error(`Offline validation failed for ${path}: ${reason}`)
        }
      }
      if (!await validateDuaCatalogRelationships(written)) throw new Error('Offline Dua catalog references failed validation.')
      await state.put(ACTIVE_KEY, new Response(manifest.version, { headers: { 'Content-Type': 'text/plain' } }))
      const oldPackages = (await caches.keys()).filter((name) => /^ayat-offline-[a-f0-9]{16}$/.test(name) && name !== stageName)
      await Promise.all(oldPackages.map((name) => caches.delete(name)))
      port?.postMessage({ type: manualDownload ? 'COMPLETE' : 'SYNC_COMPLETE', total, version: manifest.version })
    } catch (error) {
      port?.postMessage({ type: manualDownload ? 'FAILED' : 'SYNC_FAILED', message: error instanceof Error ? error.message : 'Offline download failed.' })
    }
  })())
})
