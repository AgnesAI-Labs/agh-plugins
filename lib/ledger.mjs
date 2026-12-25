// Content-addressed evidence ledger.
//
// Layout under the configured root:
//   objects/<sha256>   immutable text snapshots
//   blobs/<sha256>     immutable original source bytes
//   index.jsonl        evidence registrations (append-only)
//   claims.jsonl       claim registrations (append-only)
//   verdicts.jsonl     verdicts (latest line per claim wins)
//   disproofs.jsonl    negative knowledge, keyed by claim text hash
//
// Every content read recomputes the SHA-256 of the stored object: a mismatch is
// reported as `tampered`, a deleted object as `missing`. Nothing is repaired.
import { createHash, randomBytes } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

export function sha256Of(content) {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

export function sha256OfBytes(content) {
  return createHash('sha256').update(content).digest('hex')
}

export class LedgerError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'LedgerError'
    this.code = code
  }
}

const HASH_RE = /^[0-9a-f]{64}$/u

async function readJournal(file) {
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw new LedgerError('IO', `cannot read journal ${path.basename(file)}: ${error?.message ?? String(error)}`)
  }
  const lines = []
  const rows = text.split('\n')
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (row.trim() === '') continue
    try {
      lines.push(JSON.parse(row))
    } catch {
      throw new LedgerError('JOURNAL_CORRUPT', `corrupt JSONL at ${path.basename(file)}:${index + 1}`)
    }
  }
  return lines
}

export class EvidenceLedger {
  constructor(root) {
    this.root = root
    this.queue = Promise.resolve()
  }

  get objectsDir() {
    return path.join(this.root, 'objects')
  }

  get blobsDir() {
    return path.join(this.root, 'blobs')
  }

  get indexFile() {
    return path.join(this.root, 'index.jsonl')
  }

  get claimsFile() {
    return path.join(this.root, 'claims.jsonl')
  }

  get verdictsFile() {
    return path.join(this.root, 'verdicts.jsonl')
  }

  get disproofsFile() {
    return path.join(this.root, 'disproofs.jsonl')
  }

  enqueue(work) {
    const run = this.queue.then(work)
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  async ensureLayout() {
    await mkdir(this.objectsDir, { recursive: true })
    await mkdir(this.blobsDir, { recursive: true })
  }

  async writeObject(hash, content) {
    const target = path.join(this.objectsDir, hash)
    try {
      await readFile(target)
      return
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw new LedgerError('IO', `cannot stat object ${hash}: ${error?.message ?? String(error)}`)
      }
    }
    const temporary = path.join(this.objectsDir, `.${hash}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`)
    await writeFile(temporary, content, 'utf8')
    try {
      await rename(temporary, target)
    } catch (error) {
      try {
        await readFile(target)
      } catch {
        throw new LedgerError('IO', `cannot commit object ${hash}: ${error?.message ?? String(error)}`)
      }
    }
  }

  /**
   * Register one snapshot. Identical content dedupes to the stored object; a
   * reused id with different content is refused (history is never rewritten).
   */
  async putEvidence(input) {
    return this.enqueue(async () => {
      await this.ensureLayout()
      const hash = sha256Of(input.content)
      const id = input.id ?? `ev-${hash.slice(0, 12)}`
      const index = await readJournal(this.indexFile)
      const existing = index.find((line) => line.id === id)
      if (existing !== undefined) {
        if (existing.hash !== hash) {
          throw new LedgerError(
            'ID_CONFLICT',
            `evidence id "${id}" is already registered with different content (indexed ${existing.hash}, new ${hash}); choose a new id — snapshots are immutable`,
          )
        }
        return { record: existing, created: false }
      }
      await this.writeObject(hash, input.content)
      const record = {
        id,
        hash,
        title: input.title,
        origin: input.origin,
        capturedAt: input.capturedAt,
        bytes: Buffer.byteLength(input.content, 'utf8'),
        ...(input.originVerified === true ? { originVerified: true } : { originUnverified: true }),
        ...(input.requestedOrigin === undefined ? {} : { requestedOrigin: input.requestedOrigin }),
        ...(input.originStatus === undefined ? {} : { originStatus: input.originStatus }),
        ...(input.originTruncated === true ? { originTruncated: true } : {}),
        ...(input.originContentKind === undefined ? {} : { originContentKind: input.originContentKind }),
        ...(input.sourceFile === undefined ? {} : { sourceFile: input.sourceFile }),
        ...(input.journal === undefined ? {} : { journal: input.journal }),
        ...(input.year === undefined ? {} : { year: input.year }),
      }
      await appendFile(this.indexFile, `${JSON.stringify(record)}\n`, 'utf8')
      return { record, created: true }
    })
  }

  /** Preserve exact original bytes; existing bytes are verified, never repaired. */
  async putBlob(content) {
    return this.enqueue(async () => {
      await this.ensureLayout()
      const hash = sha256OfBytes(content)
      const target = path.join(this.blobsDir, hash)
      try {
        const existing = await readFile(target)
        if (sha256OfBytes(existing) !== hash) {
          throw new LedgerError('JOURNAL_CORRUPT', `source blob ${hash} does not match its content address`)
        }
        return hash
      } catch (error) {
        if (error instanceof LedgerError) throw error
        if (error?.code !== 'ENOENT') {
          throw new LedgerError('IO', `cannot stat source blob ${hash}: ${error?.message ?? String(error)}`)
        }
      }
      const temporary = path.join(this.blobsDir, `.${hash}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`)
      await writeFile(temporary, content)
      try {
        await rename(temporary, target)
      } catch (error) {
        try {
          const existing = await readFile(target)
          if (sha256OfBytes(existing) === hash) return hash
        } catch {
          /* fall through */
        }
        throw new LedgerError('IO', `cannot commit source blob ${hash}: ${error?.message ?? String(error)}`)
      }
      return hash
    })
  }

  /** Register claims; identical re-registration is idempotent, drift is refused. */
  async registerClaims(claims, registeredAt) {
    return this.enqueue(async () => {
      await this.ensureLayout()
      const journal = await readJournal(this.claimsFile)
      const out = []
      for (const claim of claims) {
        const existing = journal.find((line) => line.id === claim.id)
        if (existing !== undefined) {
          const same =
            existing.text === claim.text &&
            JSON.stringify(existing.evidenceIds) === JSON.stringify(claim.evidenceIds)
          if (!same) {
            throw new LedgerError(
              'ID_CONFLICT',
              `claim id "${claim.id}" is registered with different text or bindings; choose a new claim id — registrations are immutable`,
            )
          }
          out.push(existing)
          continue
        }
        const line = { ...claim, registeredAt }
        await appendFile(this.claimsFile, `${JSON.stringify(line)}\n`, 'utf8')
        journal.push(line)
        out.push(line)
      }
      return out
    })
  }

  async recordVerdict(verdict, at) {
    return this.enqueue(async () => {
      await this.ensureLayout()
      await appendFile(this.verdictsFile, `${JSON.stringify({ ...verdict, at })}\n`, 'utf8')
    })
  }

  async recordDisproof(disproof, at) {
    return this.enqueue(async () => {
      await this.ensureLayout()
      await appendFile(this.disproofsFile, `${JSON.stringify({ ...disproof, at })}\n`, 'utf8')
    })
  }

  async listEvidence() {
    return readJournal(this.indexFile)
  }

  async getEvidence(id) {
    const index = await this.listEvidence()
    return index.find((line) => line.id === id)
  }

  async listClaims() {
    return readJournal(this.claimsFile)
  }

  async getClaim(id) {
    const claims = await this.listClaims()
    return claims.find((line) => line.id === id)
  }

  async latestVerdicts() {
    const journal = await readJournal(this.verdictsFile)
    const latest = new Map()
    for (const line of journal) latest.set(line.claimId, line)
    return latest
  }

  async latestDisproofs() {
    const journal = await readJournal(this.disproofsFile)
    const latest = new Map()
    for (const line of journal) latest.set(line.claimHash, line)
    return latest
  }

  /** Read one snapshot and re-hash it — the tamper-detection path. */
  async readContent(id) {
    const record = await this.getEvidence(id)
    if (record === undefined) return undefined
    if (!HASH_RE.test(String(record.hash))) {
      throw new LedgerError(
        'JOURNAL_CORRUPT',
        `evidence "${id}" has an invalid content hash in index.jsonl (expected 64 lowercase hex characters); refusing to read outside objects/`,
      )
    }
    let content
    try {
      content = await readFile(path.join(this.objectsDir, record.hash), 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return { content: '', integrity: 'missing' }
      throw new LedgerError('IO', `cannot read object ${record.hash}: ${error?.message ?? String(error)}`)
    }
    return { content, integrity: sha256Of(content) === record.hash ? 'ok' : 'tampered' }
  }
}
