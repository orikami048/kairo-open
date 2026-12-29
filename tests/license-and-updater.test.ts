import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createWebServer } from '../src/web.ts'
import { LicenseManager } from '../src/license.ts'
import { AutoUpdater, compareSemver, createPreUpgradeDbBackup, readSlotState, safeExtractZip, writeSlotState } from '../src/updater.ts'
import { promotePendingUpgrade, rollbackPendingUpgrade } from '../src/supervisor.ts'
import { createZipFromDirectory } from '../scripts/zip-writer.mjs'

type WorkerFetch = (request: Request, env: unknown, ctx: unknown) => Promise<Response>
const loadWorkerHandler = async (): Promise<WorkerFetch> => {
  const mod = await import(new URL('../cloudflare/src/index.ts', import.meta.url).href) as { handleWorkerRequest: WorkerFetch }
  return mod.handleWorkerRequest
}

// Minimal real SQLite-backed D1 + memory R2 bridge to test real Client <-> Cloudflare Worker protocol end-to-end
function createInProcessLicenseServer() {
  const migrationSql = readFileSync(resolve('cloudflare', 'migrations', '0001_init.sql'), 'utf8')
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(migrationSql)

  const db = {
    prepare(query: string) {
      let bound: unknown[] = []
      const s = {
        _query: query,
        _bound: bound,
        bind(...values: unknown[]) { bound = values; s._bound = values; return s },
        async first() { return sqlite.prepare(query).get(...(bound as never[])) ?? null },
        async all() { return { results: sqlite.prepare(query).all(...(bound as never[])), success: true, meta: { changes: 0 } } },
        async run() {
          const info = sqlite.prepare(query).run(...(bound as never[]))
          return { success: true, meta: { changes: Number(info.changes ?? 0) } }
        },
      }
      return s
    },
    async batch(stmts: Array<{ _query: string, _bound: unknown[] }>) {
      sqlite.exec('BEGIN IMMEDIATE')
      try {
        const res = []
        for (const s of stmts) {
          const info = sqlite.prepare(s._query).run(...(s._bound as never[]))
          res.push({ success: true, results: [], meta: { changes: Number(info.changes ?? 0) } })
        }
        sqlite.exec('COMMIT')
        return res
      } catch (err) {
        try { if (sqlite.isTransaction) sqlite.exec('ROLLBACK') } catch {}
        throw err
      }
    },
  }

  const r2Store = new Map<string, { bytes: Uint8Array, customMetadata?: Record<string, string>, etag: string }>()
  const bucket = {
    async put(key: string, value: ReadableStream<Uint8Array> | Uint8Array | ArrayBuffer, opts?: { customMetadata?: Record<string, string>, sha256?: string, onlyIf?: { etagDoesNotMatch?: string } }) {
      if (opts?.onlyIf?.etagDoesNotMatch === '*' && r2Store.has(key)) return null
      let bytes: Uint8Array
      if (value instanceof Uint8Array) bytes = value
      else if (value instanceof ArrayBuffer) bytes = new Uint8Array(value)
      else {
        const chunks: Uint8Array[] = []
        const reader = value.getReader()
        while (true) {
          const { done, value: chunk } = await reader.read()
          if (done) break
          chunks.push(chunk)
        }
        const total = chunks.reduce((n, c) => n + c.byteLength, 0)
        bytes = new Uint8Array(total)
        let off = 0
        for (const c of chunks) { bytes.set(c, off); off += c.byteLength }
      }
      const sha = createHash('sha256').update(bytes).digest('hex')
      if (opts?.sha256 && opts.sha256.toLowerCase() !== sha) throw new Error('checksum mismatch')
      const etag = `"${sha.slice(0, 12)}"`
      r2Store.set(key, { bytes, customMetadata: opts?.customMetadata, etag })
      return { key, size: bytes.byteLength, httpEtag: etag, customMetadata: opts?.customMetadata }
    },
    async head(key: string) {
      const it = r2Store.get(key)
      return it ? { key, size: it.bytes.byteLength, httpEtag: it.etag, customMetadata: it.customMetadata } : null
    },
    async get(key: string) {
      const it = r2Store.get(key)
      if (!it) return null
      return {
        key,
        size: it.bytes.byteLength,
        httpEtag: it.etag,
        customMetadata: it.customMetadata,
        body: new ReadableStream<Uint8Array>({
          start(c) { c.enqueue(it.bytes); c.close() },
        }),
      }
    },
  }

  const licPair = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const relPair = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const adminToken = 'e2e-admin-secret'
  const env = {
    LICENSE_DB: db,
    RELEASES_BUCKET: bucket,
    LICENSE_SIGNING_PRIVATE_KEY: licPair.privateKey,
    LICENSE_SIGNING_KEY_ID: 'lic-v1',
    LICENSE_PUBLIC_KEYS_JSON: JSON.stringify({ 'lic-v1': licPair.publicKey }),
    RELEASE_PUBLIC_KEYS_JSON: JSON.stringify({ 'rel-v1': relPair.publicKey }),
    ADMIN_API_TOKEN: adminToken,
    DEFAULT_MAX_DEVICES: '2',
    DEFAULT_TRANSFER_LIMIT_30D: '2',
  }

  let offline = false
  const pending: Promise<unknown>[] = []
  const ctx = {
    waitUntil(p: Promise<unknown>) { pending.push(p) },
    passThroughOnException() {},
  }

  const fetchImpl: typeof fetch = async (input, init) => {
    if (offline) throw new TypeError('Simulated offline network')
    const handleWorkerRequest = await loadWorkerHandler()
    const req = input instanceof Request ? input : new Request(String(input), init)
    const res = await handleWorkerRequest(req, env, ctx)
    await Promise.allSettled(pending.splice(0))
    return res
  }

  return {
    fetchImpl,
    licPublicKeys: { 'lic-v1': licPair.publicKey },
    relPublicKeys: { 'rel-v1': relPair.publicKey },
    relPrivateKey: relPair.privateKey,
    adminToken,
    setOffline(val: boolean) { offline = val },
    close() { sqlite.close() },
  }
}

const hashOf = (s: string) => createHash('sha256').update(s).digest('hex')

test('commercial license gate, 2-seat transfer, offline fail-open, and anti-resurrection tombstone', async () => {
  const srv = createInProcessLicenseServer()
  const pc1Dir = mkdtempSync(join(tmpdir(), 'kairo-lic-pc1-'))
  const pc2Dir = mkdtempSync(join(tmpdir(), 'kairo-lic-pc2-'))
  const pc3Dir = mkdtempSync(join(tmpdir(), 'kairo-lic-pc3-'))

  // Create a 2-seat key via Worker Admin API
  const createRes = await srv.fetchImpl('https://release.kairo.test/api/v1/admin/licenses', {
    method: 'POST',
    headers: { Authorization: `Bearer ${srv.adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ customerName: '王总', maxDevices: 2 }),
  })
  const created = await createRes.json() as { licenses: Array<{ license_key: string }> }
  const licenseKey = created.licenses[0].license_key

  const licenseConfig = {
    enforced: true,
    serverUrl: 'https://release.kairo.test',
    licensePublicKeys: srv.licPublicKeys,
    releasePublicKeys: srv.relPublicKeys,
    channel: 'stable' as const,
  }

  const web = await createWebServer({
    baseDir: pc1Dir,
    port: 0,
    licenseConfig,
    licenseFetch: srv.fetchImpl,
    machineHash: hashOf('machine-pc1'),
    deviceName: 'BOSS-OFFICE',
    pendingUpgrade: true,
    readyNonce: 'nonce-abc-123',
    promoteSecret: 'promote-secret-xyz-999',
  })

  try {
    // 1. Before promotion: business APIs & MCP return 503; readyNonce is NOT accepted as promoteSecret
    const prePromoteState = await fetch(`${web.url}/api/state`)
    assert.equal(prePromoteState.status, 503)
    const prePromoteMcp = await fetch(`${web.url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    assert.equal(prePromoteMcp.status, 503)

    const readyBefore = await (await fetch(`${web.url}/api/health/ready`)).json() as { readyNonce: string, promoted: boolean }
    assert.equal(readyBefore.readyNonce, 'nonce-abc-123')
    assert.equal(readyBefore.promoted, false)
    // Supplying public readyNonce instead of private promoteSecret must fail 403!
    const badPromote = await fetch(`${web.url}/api/system/promote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: 'nonce-abc-123' }),
    })
    assert.equal(badPromote.status, 403)
    const goodPromote = await fetch(`${web.url}/api/system/promote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: 'promote-secret-xyz-999' }),
    })
    assert.equal(goodPromote.status, 200)

    // 2. After promotion but before activation: /api/state is locked with zero business leakage; /api/cards & /mcp blocked 403
    const lockedState = await (await fetch(`${web.url}/api/state`)).json() as Record<string, unknown>
    assert.equal(lockedState.locked, true)
    assert.equal(lockedState.messages, undefined)
    assert.equal(lockedState.cards, undefined)

    const blockedCards = await fetch(`${web.url}/api/cards`)
    assert.equal(blockedCards.status, 403)
    const blockedMcp = await fetch(`${web.url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    assert.equal(blockedMcp.status, 403)

    // 3. Activate PC1 via web endpoint -> immediately unlocks full workspace
    const act1 = await (await fetch(`${web.url}/api/license/activate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ licenseKey }),
    })).json() as { ok: boolean, status: { licensed: boolean, deviceId: string } }
    assert.equal(act1.ok, true)
    assert.equal(act1.status.licensed, true)

    const unlockedState = await (await fetch(`${web.url}/api/state`)).json() as { locked: boolean, cards: unknown[] }
    assert.equal(unlockedState.locked, false)
    assert.ok(Array.isArray(unlockedState.cards))

    // Save backup copy of license-state.json on PC1 to test anti-resurrection later
    const savedStateBackup = readFileSync(join(pc1Dir, 'data', 'license-state.json'), 'utf8')

    // 4. Offline Fail-Open: disconnect server -> PC1 online check MUST keep PC1 licensed!
    srv.setOffline(true)
    const offlineCheck = await web.license.checkOnline()
    assert.equal(offlineCheck.outcome, 'offline')
    assert.equal(web.license.isLicensed(), true)
    srv.setOffline(false)

    // 5. PC2 activates (2/2 seats full); PC3 hits DEVICE_LIMIT_REACHED then kicks PC1
    const lic2 = new LicenseManager({ dataDir: pc2Dir, config: licenseConfig, fetchImpl: srv.fetchImpl, machineHash: hashOf('machine-pc2'), deviceName: 'BOSS-HOME' })
    const act2 = await lic2.activate(licenseKey)
    assert.equal(act2.ok, true)

    const lic3 = new LicenseManager({ dataDir: pc3Dir, config: licenseConfig, fetchImpl: srv.fetchImpl, machineHash: hashOf('machine-pc3'), deviceName: 'BOSS-NEW-PC' })
    const act3Full = await lic3.activate(licenseKey)
    assert.equal(act3Full.ok, false)
    assert.equal(act3Full.code, 'DEVICE_LIMIT_REACHED')
    assert.equal(act3Full.activeDevices?.length, 2)

    const act3Kick = await lic3.activate(licenseKey, act1.status.deviceId)
    assert.equal(act3Kick.ok, true)

    // 6. Kicked PC1 touches server -> receives signed Ed25519 revocation receipt & immediately locks!
    const pc1Check = await web.license.checkOnline()
    assert.equal(pc1Check.outcome, 'revoked')
    assert.equal(web.license.isLicensed(), false)
    const relockedState = await (await fetch(`${web.url}/api/state`)).json() as { locked: boolean, license: { status: string } }
    assert.equal(relockedState.locked, true)
    assert.equal(relockedState.license.status, 'revoked')

    // PC2 remains unaffected!
    const pc2Check = await lic2.checkOnline()
    assert.equal(pc2Check.outcome, 'valid')
    assert.equal(lic2.isLicensed(), true)

    // 7. Anti-resurrection: even if someone restores old license-state.json from backup on PC1,
    // SQLite meta still holds highestRevokedEpoch >= 1 so PC1 refuses to resurrect the old cert!
    writeFileSync(join(pc1Dir, 'data', 'license-state.json'), savedStateBackup, 'utf8')
    const resurrectedCheck = new LicenseManager({
      dataDir: pc1Dir,
      config: licenseConfig,
      fetchImpl: srv.fetchImpl,
      machineHash: hashOf('machine-pc1'),
      metaGet: k => web.store.getMeta(k),
      metaSet: (k, v) => web.store.setMeta(k, v),
    })
    assert.equal(resurrectedCheck.isLicensed(), false)
  } finally {
    await web.close()
    srv.close()
    rmSync(pc1Dir, { recursive: true, force: true })
    rmSync(pc2Dir, { recursive: true, force: true })
    rmSync(pc3Dir, { recursive: true, force: true })
  }
})

test('A/B auto-updater offline signature check, safe ZIP extraction, pre-upgrade DB backup & rollback', async () => {
  const srv = createInProcessLicenseServer()
  const rootDir = mkdtempSync(join(tmpdir(), 'kairo-upd-root-'))
  const dataDir = join(rootDir, 'data-root')
  const appRoot = join(rootDir, 'app-root')
  const buildSrc = join(rootDir, 'build-v0.2.0')
  mkdirSync(join(dataDir, 'data'), { recursive: true })
  mkdirSync(join(appRoot, 'releases', 'v0.1.0', 'public'), { recursive: true })
  mkdirSync(join(buildSrc, 'app'), { recursive: true })
  mkdirSync(join(buildSrc, 'public'), { recursive: true })
  writeFileSync(join(buildSrc, 'app', 'web.mjs'), 'console.log("v0.2.0")\n')
  writeFileSync(join(buildSrc, 'public', 'index.html'), '<h1>Kairo 0.2.0</h1>\n')
  writeFileSync(join(buildSrc, 'package.json'), JSON.stringify({ name: 'kairo', version: '0.2.0' }))
  writeSlotState(appRoot, { activeVersion: '0.1.0', activeSeq: 1, failedVersions: {}, updatedAt: Date.now() })

  // Seed SQLite DB to verify pre-upgrade backup + rollback restoration
  const dbPath = join(dataDir, 'data', 'boss-agent.db')
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample(val) VALUES (\'original-good-data\');')
  db.close()

  try {
    // 1. Create valid license & activate
    const createRes = await srv.fetchImpl('https://release.kairo.test/api/v1/admin/licenses', {
      method: 'POST',
      headers: { Authorization: `Bearer ${srv.adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ customerName: '更新测试客户' }),
    })
    const { licenses } = await createRes.json() as { licenses: Array<{ license_key: string }> }
    const licenseKey = licenses[0].license_key

    const lic = new LicenseManager({
      dataDir,
      config: {
        enforced: true,
        serverUrl: 'https://release.kairo.test',
        licensePublicKeys: srv.licPublicKeys,
        releasePublicKeys: srv.relPublicKeys,
        channel: 'stable',
      },
      fetchImpl: srv.fetchImpl,
      machineHash: hashOf('upd-machine'),
    })
    assert.equal((await lic.activate(licenseKey)).ok, true)

    // 2. Pack release zip with zero-dep zip writer, upload to R2, and sign manifest offline
    const zipPath = join(rootDir, 'kairo-0.2.0-win-x64.zip')
    createZipFromDirectory(buildSrc, zipPath)
    const zipBytes = readFileSync(zipPath)
    const sha256 = createHash('sha256').update(zipBytes).digest('hex')

    const upRes = await srv.fetchImpl('https://release.kairo.test/api/v1/admin/releases/stable/0.2.0/bundle?arch=win-x64', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${srv.adminToken}`, 'Content-Type': 'application/zip', 'X-Kairo-Sha256': sha256 },
      body: zipBytes,
    })
    assert.equal(upRes.status, 201)

    const payload = JSON.stringify({
      version: '0.2.0',
      releaseSeq: 2,
      channel: 'stable',
      arch: 'win-x64',
      r2Key: 'releases/stable/0.2.0/kairo-0.2.0-win-x64.zip',
      sha256,
      sizeBytes: zipBytes.byteLength,
      minNodeVersion: '24.2.0',
      notes: '自动更新测试版本',
      publishedAt: Date.now(),
    })
    const sig = cryptoSign(null, Buffer.from(`release\nrel-v1\n${payload}`, 'utf8'), srv.relPrivateKey).toString('base64url')
    const pubRes = await srv.fetchImpl('https://release.kairo.test/api/v1/admin/releases/publish', {
      method: 'POST',
      headers: { Authorization: `Bearer ${srv.adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest: { format: 'kairo-ed25519-v1', kind: 'release', kid: 'rel-v1', payload, signature: sig } }),
    })
    assert.equal(pubRes.status, 200)

    // 3. AutoUpdater stages pending slot WITHOUT creating a stale download-time DB snapshot
    const updater = new AutoUpdater({
      appRoot,
      appDir: join(appRoot, 'releases', 'v0.1.0'),
      dataDir,
      currentVersion: '0.1.0',
      license: lic,
      arch: 'win-x64',
      fetchImpl: srv.fetchImpl,
    })
    const stageRes = await updater.checkAndStage({ manual: true })
    assert.equal(stageRes.ok, true)
    assert.equal(stageRes.readyVersion, '0.2.0')
    assert.equal(existsSync(join(appRoot, 'releases', 'v0.2.0', 'app', 'web.mjs')), true)
    const slotAfterStage = readSlotState(appRoot)
    assert.equal(slotAfterStage.pendingVersion, '0.2.0')
    assert.equal(slotAfterStage.pendingSha256, sha256)
    assert.equal(slotAfterStage.pendingBackupPath, undefined)

    // 4. Supervisor creates exclusive DB backup right before launching v0.2.0; failed v0.2.0 mutates DB -> atomic rollback restores!
    const bk = createPreUpgradeDbBackup(dataDir, '0.1.0', '0.2.0')
    assert.equal(bk.status, 'ok')
    if (bk.status !== 'ok') throw new Error('expected ok backup')
    writeSlotState(appRoot, {
      ...slotAfterStage,
      pendingBackupPath: bk.backupPath,
      pendingBackupSize: bk.size,
      pendingBackupSha256: bk.sha256,
      databasePreviouslyExisted: true,
    })

    const mutatedDb = new DatabaseSync(dbPath)
    mutatedDb.exec("UPDATE sample SET val = 'corrupted-by-bad-upgrade';")
    mutatedDb.close()

    const rb = rollbackPendingUpgrade(appRoot, dataDir, 'simulated_crash')
    assert.equal(rb.ok, true)
    assert.equal(rb.rolledBackFrom, '0.2.0')
    assert.equal(rb.activeVersion, '0.1.0')
    assert.equal(rb.dbRestored, true)

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true })
    const row = verifyDb.prepare('SELECT val FROM sample').get() as { val: string }
    verifyDb.close()
    assert.equal(row.val, 'original-good-data')

    const slotAfterRb = readSlotState(appRoot)
    assert.equal(slotAfterRb.pendingVersion, undefined)
    assert.ok(slotAfterRb.failedVersions['0.2.0'])

    // Background (non-manual) check must now skip known-failed 0.2.0 instead of infinite download loop
    const skipRes = await updater.checkAndStage({ manual: false })
    assert.equal(skipRes.available, false)

    // 5. Simulate successful promotion -> updates activeVersion/previousVersion & prunes only valid release dirs
    mkdirSync(join(appRoot, 'releases', 'v0.0.9'), { recursive: true })
    mkdirSync(join(appRoot, 'releases', 'custom-user-notes'), { recursive: true })
    const bk2 = createPreUpgradeDbBackup(dataDir, '0.1.0', '0.2.0')
    writeSlotState(appRoot, {
      ...slotAfterRb,
      pendingVersion: '0.2.0',
      pendingSeq: 2,
      pendingSha256: sha256,
      pendingBackupPath: bk2.status === 'ok' ? bk2.backupPath : undefined,
    })
    const promo = promotePendingUpgrade(appRoot, '0.2.0', dataDir)
    assert.equal(promo.activeVersion, '0.2.0')
    assert.equal(promo.previousVersion, '0.1.0')
    assert.equal(existsSync(join(appRoot, 'releases', 'v0.0.9')), false)
    assert.equal(existsSync(join(appRoot, 'releases', 'custom-user-notes')), true)
    assert.equal(existsSync(join(appRoot, 'releases', 'v0.1.0')), true)
    assert.equal(existsSync(join(appRoot, 'releases', 'v0.2.0')), true)

    // SemVer 2.0.0 numeric prerelease ordering check
    assert.equal(compareSemver('1.0.0-beta.10', '1.0.0-beta.2') > 0, true)
    assert.equal(compareSemver('1.0.0', '1.0.0-rc.1') > 0, true)

    // 6. Verify Zip Slip and NTFS ADS colon rejection on malicious central directory entry
    const makeSingleEntryZip = (entryName: string) => {
      const nameBuf = Buffer.from(entryName, 'utf8')
      const lfh = Buffer.alloc(30)
      lfh.writeUInt32LE(0x04034b50, 0); lfh.writeUInt16LE(20, 4); lfh.writeUInt16LE(nameBuf.length, 26)
      const cdh = Buffer.alloc(46)
      cdh.writeUInt32LE(0x02014b50, 0); cdh.writeUInt16LE(20, 4); cdh.writeUInt16LE(20, 6); cdh.writeUInt16LE(nameBuf.length, 28)
      const eocd = Buffer.alloc(22)
      eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10)
      eocd.writeUInt32LE(cdh.length + nameBuf.length, 12)
      eocd.writeUInt32LE(lfh.length + nameBuf.length, 16)
      return Buffer.concat([lfh, nameBuf, cdh, nameBuf, eocd])
    }
    const evilZipPath = join(rootDir, 'evil.zip')
    writeFileSync(evilZipPath, makeSingleEntryZip('../evil.txt'))
    assert.throws(() => safeExtractZip(evilZipPath, join(rootDir, 'evil-out')), /危险 ZIP 路径段|Zip Slip/)

    const adsZipPath = join(rootDir, 'ads.zip')
    writeFileSync(adsZipPath, makeSingleEntryZip('app/foo:stream.txt'))
    assert.throws(() => safeExtractZip(adsZipPath, join(rootDir, 'ads-out')), /危险 ZIP 路径段/)
  } finally {
    srv.close()
    rmSync(rootDir, { recursive: true, force: true })
  }
})
