// Star count for the About tab: one read-only GitHub API leg, exactly as the
// upstream host half behaved.
//
// Invariants carried over verbatim from the source:
//   * read-only: GET https://api.github.com/repos/<owner>/<name>, no writes, no
//     credentials, no token borrowing (starring a repo needs user credentials
//     and is deliberately not implemented);
//   * a network/limits failure is never surfaced as a hard error - the caller
//     gets the last known value with `stale: true`, or `ok: false` with a
//     reason, and the About panel keeps rendering;
//   * a 10 minute TTL on success only: failures do not start the cooldown, so
//     the next call retries;
//   * concurrent calls collapse into one outbound request;
//   * the on-disk cache is written atomically (same-directory `.tmp` + rename),
//     because a half-written JSON file would disable the offline fallback for
//     good;
//   * the outbound request is bounded by a timeout so a hung connection cannot
//     hold the caller.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const STAR_TTL_MS = 10 * 60 * 1000
export const STAR_FETCH_TIMEOUT_MS = 8000

const USER_AGENT = 'agh-plugin-wallpaper-engine-about-notice'

function errorText(error) {
  if (!error) return 'unknown error'
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return 'timeout'
  return error.message ? String(error.message) : String(error)
}

/** Shape check: a wrong payload means "no number", never a made-up number. */
export function starsFromApi(json) {
  const value = json && json.stargazers_count
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null
}

export async function defaultFetchJson(url, timeoutMs) {
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined
  const res = await fetch(url, {
    redirect: 'follow',
    ...(signal ? { signal } : {}),
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'application/vnd.github+json',
    },
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

export class StarCountCache {
  constructor(options = {}) {
    this.cacheFile = typeof options.cacheFile === 'string' && options.cacheFile ? options.cacheFile : null
    this.ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs >= 0 ? options.ttlMs : STAR_TTL_MS
    this.timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : STAR_FETCH_TIMEOUT_MS
    this.fetchJson = typeof options.fetchJson === 'function' ? options.fetchJson : defaultFetchJson
    this.log = typeof options.log === 'function' ? options.log : () => {}
    this.memory = null
    this.inflight = new Map()
  }

  fresh(entry, repo) {
    return Boolean(entry) && entry.repo === repo && Number.isFinite(entry.count) && Number.isFinite(entry.at) && Date.now() - entry.at < this.ttlMs
  }

  readDisk(repo) {
    if (!this.cacheFile) return null
    try {
      const parsed = JSON.parse(readFileSync(this.cacheFile, 'utf8'))
      if (!parsed || parsed.repo !== repo) return null
      if (!Number.isFinite(parsed.count) || !Number.isFinite(parsed.at)) return null
      return { repo: parsed.repo, count: parsed.count, at: parsed.at }
    } catch {
      // Missing or unreadable cache is simply "no cache": it is not the truth.
      return null
    }
  }

  writeDisk(entry) {
    if (!this.cacheFile) return
    try {
      mkdirSync(path.dirname(this.cacheFile), { recursive: true })
      const tmp = `${this.cacheFile}.tmp`
      writeFileSync(tmp, JSON.stringify({ repo: entry.repo, count: entry.count, at: entry.at }))
      renameSync(tmp, this.cacheFile)
    } catch (error) {
      // A failed cache write never fails the answer; the next call can still
      // fetch over the network.
      try {
        this.log(`star-count cache write failed: ${errorText(error)}`)
      } catch {
        /* logging must never throw */
      }
    }
  }

  async fetchOnce(repo) {
    const url = `https://api.github.com/repos/${repo}`
    const json = await this.fetchJson(url, this.timeoutMs)
    const count = starsFromApi(json)
    if (count === null) throw new Error('unexpected payload')
    const entry = { repo, count, at: Date.now() }
    this.memory = entry
    this.writeDisk(entry)
    return entry
  }

  /** Collapse concurrent requests for the same repository into one outbound call. */
  fetchShared(repo) {
    const existing = this.inflight.get(repo)
    if (existing) return existing
    const promise = this.fetchOnce(repo).finally(() => {
      if (this.inflight.get(repo) === promise) this.inflight.delete(repo)
    })
    this.inflight.set(repo, promise)
    return promise
  }

  /**
   * Read the star count for `repo` ({ ok, count, fetchedAt, stale, source }).
   * `refresh: true` skips the TTL and forces an outbound read (still falling
   * back to the cached value when the network fails).
   */
  async read(repo, { refresh = false } = {}) {
    if (!repo) return { ok: false, count: null, error: 'no-repository', source: 'none' }

    const memory = this.memory && this.memory.repo === repo ? this.memory : null
    const disk = memory ? null : this.readDisk(repo)
    const cached = memory || disk

    if (!refresh && cached && this.fresh(cached, repo)) {
      this.memory = cached
      return { ok: true, count: cached.count, fetchedAt: cached.at, stale: false, source: memory ? 'memory' : 'disk' }
    }

    try {
      const got = await this.fetchShared(repo)
      return { ok: true, count: got.count, fetchedAt: got.at, stale: false, source: 'network' }
    } catch (error) {
      const message = errorText(error)
      try {
        this.log(`star-count fetch failed for ${repo}: ${message}`)
      } catch {
        /* logging must never throw */
      }
      const fallback = (this.memory && this.memory.repo === repo ? this.memory : null) || this.readDisk(repo)
      if (fallback) {
        return { ok: true, count: fallback.count, fetchedAt: fallback.at, stale: true, source: 'cache', error: message }
      }
      return { ok: false, count: null, error: message, source: 'network' }
    }
  }
}
