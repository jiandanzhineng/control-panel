const fileStorage = require('../utils/fileStorage')
const { createHash } = require('crypto')

// A version string is not a package identity; also bind saved settings to digest and source.
function releaseKey(id, release) {
  const identity = [id, release.kind, release.version, release.packageSha256 ?? null, release.registrySource ?? null]
  return `gamecfg_release_${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`
}

function getReleasePlay(id, release) {
  try { return JSON.parse(fileStorage.getItem(releaseKey(id, release))) || {} } catch (_) { return {} }
}

function migrateReleasePlay(id, release, { lastPlayed, playCount, lastDeviceMap, lastParams }) {
  const key = releaseKey(id, release)
  if (!fileStorage.getItem(key)) fileStorage.setItemAtomic(key, { lastPlayed, playCount, lastDeviceMap, lastParams })
}

function saveReleasePlay(id, release, { deviceMapping, deviceMap, lastDeviceMap, parameters, paramsValues, lastParams }) {
  const prior = getReleasePlay(id, release)
  const played = {
    lastPlayed: Date.now(),
    playCount: (Number(prior.playCount) || 0) + 1,
    lastDeviceMap: deviceMapping || deviceMap || lastDeviceMap || {},
    lastParams: parameters || paramsValues || lastParams || {},
  }
  fileStorage.setItemAtomic(releaseKey(id, release), played)
  return played
}

function keyFor(id) {
  return `gamecfg_${id}`
}

function getParametersForGame(id) {
  const raw = fileStorage.getItem(keyFor(id))
  if (!raw) return null
  try {
    const obj = JSON.parse(raw)
    if (obj && typeof obj === 'object' && obj.parameters && typeof obj.parameters === 'object') return obj.parameters
  } catch (_) {}
  return null
}

function saveParametersForGame(id, params) {
  const record = { parameters: params || {}, savedAt: Date.now() }
  fileStorage.setItem(keyFor(id), JSON.stringify(record))
}

function deleteParametersForGame(id) {
  fileStorage.setItem(keyFor(id), '')
}

module.exports = { getParametersForGame, saveParametersForGame, deleteParametersForGame, getReleasePlay, saveReleasePlay, migrateReleasePlay }

