const express = require('express')
const crypto = require('crypto')
const { prisma } = require('../lib/prisma')
const { authenticateToken } = require('../middleware/auth')
const { encrypt, decrypt, encryptJSON, decryptJSON } = require('../lib/encryption')
const { getAdapter, OAUTH_TYPES, APIKEY_TYPES } = require('../pos-adapters')

const router = express.Router({ mergeParams: true })

// ── Webhook routes (no auth — validated by HMAC signature) ───────────────────
// These MUST be registered before router.use(authenticateToken)

// Debounce map: clientId → timeout handle. Prevents storm of webhook events
// triggering redundant syncs (e.g. Square fires 20 events for a menu edit)
const webhookDebounce = {}
const WEBHOOK_DEBOUNCE_MS = 5000 // wait 5s for more events before syncing

// T3: Event ID dedup — tracks recently seen event IDs to prevent the exact same
// payload being processed twice (e.g. Square retries a delivery failure).
// Entries are purged after DEDUP_TTL_MS to avoid unbounded memory growth.
const seenEventIds = new Map()
const DEDUP_TTL_MS = 60_000 // 60s: Square retries within this window

function isDuplicateEvent(eventId) {
  if (!eventId) return false
  if (seenEventIds.has(eventId)) return true
  seenEventIds.set(eventId, Date.now())
  // Purge stale entries (older than TTL)
  const cutoff = Date.now() - DEDUP_TTL_MS
  for (const [id, ts] of seenEventIds) {
    if (ts < cutoff) seenEventIds.delete(id)
  }
  return false
}

function scheduleWebhookSync(clientId, posType) {
  if (webhookDebounce[clientId]) clearTimeout(webhookDebounce[clientId])
  webhookDebounce[clientId] = setTimeout(async () => {
    delete webhookDebounce[clientId]
    try {
      await performMenuSync(clientId, 'webhook')
      console.log(`[Webhook] ✅ Sync complete for ${clientId} (${posType})`)
    } catch (err) {
      console.error(`[Webhook] ❌ Sync failed for ${clientId}: ${err.message}`)
    }
  }, WEBHOOK_DEBOUNCE_MS)
}

// ── Square webhook ────────────────────────────────────────────────────────────
// Events: catalog.updated, inventory.count.updated, catalog.version.updated
router.post('/webhook/square', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const clientId = req.params.clientId
    const signature = req.headers['x-square-hmacsha256-signature']
    const rawBody = req.body // Buffer (express.raw)

    // Verify HMAC signature
    const pos = await prisma.pOSConfig.findUnique({
      where: { clientId },
      select: { webhookSecret: true, connected: true, autoSyncEnabled: true, posType: true }
    })

    if (!pos || !pos.connected) return res.status(200).json({ received: true })

    if (pos.webhookSecret && signature) {
      const webhookUrl = `${process.env.API_BASE_URL}/api/clients/${clientId}/pos/webhook/square`
      const hmac = crypto.createHmac('sha256', pos.webhookSecret)
      hmac.update(webhookUrl + rawBody.toString())
      const expected = hmac.digest('base64')
      if (signature !== expected) {
        console.warn(`[Webhook] Square signature mismatch for ${clientId}`)
        return res.status(401).json({ error: 'Invalid signature' })
      }
    }

    // Respond 200 immediately — Square requires fast response
    res.status(200).json({ received: true })

    const event = JSON.parse(rawBody.toString())
    const relevantEvents = ['catalog.version.updated', 'catalog.updated', 'inventory.count.updated']

    // T3: Dedup by Square's event_id — same payload delivered twice won't double-sync
    if (isDuplicateEvent(event.event_id)) {
      console.log(`[Webhook] Square duplicate event ${event.event_id} for ${clientId} — skipped`)
      return
    }

    if (pos.autoSyncEnabled && relevantEvents.includes(event.type)) {
      console.log(`[Webhook] Square event '${event.type}' for ${clientId} — scheduling sync`)
      scheduleWebhookSync(clientId, 'square')
    }
  } catch (err) {
    console.error('[Webhook] Square handler error:', err.message)
    res.status(200).json({ received: true }) // always 200 to avoid Square retries
  }
})

// ── Clover webhook ────────────────────────────────────────────────────────────
// Events: INVENTORY_ITEM (create/update/delete)
router.post('/webhook/clover', express.json(), async (req, res) => {
  try {
    const clientId = req.params.clientId
    const signature = req.headers['x-clover-webhook-signature']
    const body = req.body

    const pos = await prisma.pOSConfig.findUnique({
      where: { clientId },
      select: { webhookSecret: true, connected: true, autoSyncEnabled: true }
    })

    if (!pos || !pos.connected) return res.status(200).json({ received: true })

    if (pos.webhookSecret && signature) {
      const expected = crypto
        .createHmac('sha256', pos.webhookSecret)
        .update(JSON.stringify(body))
        .digest('hex')
      if (signature !== expected) {
        console.warn(`[Webhook] Clover signature mismatch for ${clientId}`)
        return res.status(401).json({ error: 'Invalid signature' })
      }
    }

    res.status(200).json({ received: true })

    // Clover sends array of merchant events
    const events = Array.isArray(body) ? body : [body]

    // T3: Dedup by Clover's sequence/id field
    const cloverEventId = body.id || body.sequence
    if (isDuplicateEvent(cloverEventId)) {
      console.log(`[Webhook] Clover duplicate event ${cloverEventId} for ${clientId} — skipped`)
      return
    }

    const hasInventoryChange = events.some(e =>
      e.appId && (e.type === 'INVENTORY_ITEM' || e.type === 'MODIFIER' || e.type === 'CATEGORY')
    )

    if (pos.autoSyncEnabled && hasInventoryChange) {
      console.log(`[Webhook] Clover inventory change for ${clientId} — scheduling sync`)
      scheduleWebhookSync(clientId, 'clover')
    }
  } catch (err) {
    console.error('[Webhook] Clover handler error:', err.message)
    res.status(200).json({ received: true })
  }
})

// ── Toast webhook ─────────────────────────────────────────────────────────────
// Events: MENU_PUBLISHED (menu version published)
router.post('/webhook/toast', express.json(), async (req, res) => {
  try {
    const clientId = req.params.clientId
    const signature = req.headers['toast-signature']
    const body = req.body

    const pos = await prisma.pOSConfig.findUnique({
      where: { clientId },
      select: { webhookSecret: true, connected: true, autoSyncEnabled: true }
    })

    if (!pos || !pos.connected) return res.status(200).json({ received: true })

    if (pos.webhookSecret && signature) {
      const expected = 'sha256=' + crypto
        .createHmac('sha256', pos.webhookSecret)
        .update(JSON.stringify(body))
        .digest('hex')
      if (signature !== expected) {
        console.warn(`[Webhook] Toast signature mismatch for ${clientId}`)
        return res.status(401).json({ error: 'Invalid signature' })
      }
    }

    res.status(200).json({ received: true })

    const relevantEvents = ['MENU_PUBLISHED', 'MENU_ITEM_UPDATED', 'MENU_GROUP_UPDATED']
    const eventType = body.eventType || body.type

    // T3: Dedup by Toast's eventId
    if (isDuplicateEvent(body.eventId)) {
      console.log(`[Webhook] Toast duplicate event ${body.eventId} for ${clientId} — skipped`)
      return
    }

    if (pos.autoSyncEnabled && relevantEvents.includes(eventType)) {
      console.log(`[Webhook] Toast event '${eventType}' for ${clientId} — scheduling sync`)
      scheduleWebhookSync(clientId, 'toast')
    }
  } catch (err) {
    console.error('[Webhook] Toast handler error:', err.message)
    res.status(200).json({ received: true })
  }
})

router.use(authenticateToken)

// ── Shared menu sync logic (used by route + worker) ──────────────────────────
async function performMenuSync(clientId, syncType = 'manual') {
  const pos = await prisma.pOSConfig.findUnique({ where: { clientId } })
  if (!pos || !pos.connected) throw new Error('POS is not connected')

  const adapterConfig = await loadAdapterConfig(clientId)
  const adapter = getAdapter(adapterConfig)

  // T4: Refresh OAuth token before sync if near expiry (within 5 min buffer)
  // Toast auto-refreshes inside fetchRawMenu; Square/Clover need explicit pre-check
  if (typeof adapter.isTokenValid === 'function' && !adapter.isTokenValid()) {
    if (typeof adapter.refreshToken === 'function') {
      try {
        const refreshed = await adapter.refreshToken()
        if (refreshed?.accessToken) {
          await prisma.pOSConfig.update({
            where: { clientId },
            data: {
              oauthAccessToken: encrypt(refreshed.accessToken),
              ...(refreshed.refreshToken ? { oauthRefreshToken: encrypt(refreshed.refreshToken) } : {}),
              ...(refreshed.expiresAt ? { oauthTokenExpiresAt: new Date(refreshed.expiresAt) } : {})
            }
          })
          console.log(`[MenuSync] Token refreshed for ${clientId}`)
        }
      } catch (refreshErr) {
        console.warn(`[MenuSync] Token refresh failed for ${clientId}: ${refreshErr.message}`)
      }
    }
  }

  const start = Date.now()
  const { items } = await adapter.syncMenu()

  let itemsAdded = 0, itemsUpdated = 0, itemsRemoved = 0
  const itemErrors = []

  // Fetch existing items — include imageUrl + description so we can preserve client edits
  const existingItems = await prisma.menuItem.findMany({
    where: { clientId },
    select: { id: true, name: true, posItemId: true, imageUrl: true, description: true }
  })

  // Build lookup maps
  const byPosId = {}
  const byName = {}
  for (const e of existingItems) {
    if (e.posItemId) byPosId[e.posItemId] = e
    byName[e.name] = e
  }

  // Cache for category lookups to avoid redundant DB calls
  const categoryCache = {}

  for (const item of items) {
    // T5: Per-item try/catch — one bad item must not abort the whole batch
    try {
      // Prefer match by posItemId, fall back to name for legacy items
      const existing = item.posItemId ? (byPosId[item.posItemId] || byName[item.name]) : byName[item.name]

      if (existing) {
        // T1: Field ownership — only overwrite imageUrl/description when POS provides a value.
        // Client-set images and descriptions are preserved when POS returns null/empty.
        const updateData = {
          name: item.name,
          price: item.basePrice,
          isAvailable: item.available,
          addons: item.modifierGroups || [],
          sizes: item.variants || [],
          hasVariants: (item.variants || []).length > 0,
          posItemId: item.posItemId || existing.posItemId,
          posSource: pos.posType,
          updatedAt: new Date()
        }
        if (item.imageUrl) updateData.imageUrl = item.imageUrl        // preserve client image if POS has none
        if (item.description) updateData.description = item.description // preserve client description if POS has none

        await prisma.menuItem.update({ where: { id: existing.id }, data: updateData })
        itemsUpdated++
      } else {
        // Find or create category
        if (!categoryCache[item.category]) {
          let cat = await prisma.menuCategory.findFirst({ where: { clientId, name: item.category } })
          if (!cat) {
            cat = await prisma.menuCategory.create({ data: { clientId, name: item.category } })
          }
          categoryCache[item.category] = cat.id
        }
        await prisma.menuItem.create({
          data: {
            clientId,
            categoryId: categoryCache[item.category],
            name: item.name,
            description: item.description || null,
            price: item.basePrice,
            isAvailable: item.available,
            imageUrl: item.imageUrl || null,
            addons: item.modifierGroups || [],
            sizes: item.variants || [],
            hasVariants: (item.variants || []).length > 0,
            posItemId: item.posItemId || null,
            posSource: pos.posType
          }
        })
        itemsAdded++
      }
    } catch (itemErr) {
      // T5: Log per-item failure with its ID, continue with rest of batch
      const itemId = item.posItemId || item.name
      console.error(`[MenuSync] Item ${itemId} failed for ${clientId}: ${itemErr.message}`)
      itemErrors.push({ posItemId: itemId, error: itemErr.message })
    }
  }

  // Mark POS-sourced items not returned by POS as unavailable (soft delete)
  const posItemIds = new Set(items.map(i => i.posItemId).filter(Boolean))
  const posNames = new Set(items.map(i => i.name))
  for (const existing of existingItems) {
    if (!existing.posItemId) continue // skip manually added items
    const stillInPos = existing.posItemId
      ? posItemIds.has(existing.posItemId)
      : posNames.has(existing.name)
    if (!stillInPos) {
      await prisma.menuItem.update({
        where: { id: existing.id },
        data: { isAvailable: false }
      })
      itemsRemoved++
    }
  }

  const durationMs = Date.now() - start

  await prisma.pOSConfig.update({
    where: { clientId },
    data: {
      lastMenuSyncAt: new Date(),
      lastAutoSyncAt: syncType !== 'manual' ? new Date() : undefined,
      menuItemsCount: items.length
    }
  })

  const syncStatus = itemErrors.length > 0 && (itemsAdded + itemsUpdated) === 0 ? 'failed' : 'success'
  await prisma.menuSyncLog.create({
    data: {
      clientId,
      posConfigId: pos.id,
      syncType,
      status: syncStatus,
      itemsAdded,
      itemsUpdated,
      itemsRemoved,
      totalItems: items.length,
      durationMs,
      ...(itemErrors.length > 0 ? { errorMessage: `${itemErrors.length} item(s) failed: ${itemErrors.map(e => e.posItemId).join(', ')}` } : {})
    }
  })

  return { itemsAdded, itemsUpdated, itemsRemoved, totalItems: items.length, durationMs, itemErrors }
}

module.exports.performMenuSync = performMenuSync

// Helper: load POSConfig + decrypt credentials into adapter config
async function loadAdapterConfig(clientId) {
  const pos = await prisma.pOSConfig.findUnique({ where: { clientId } })
  if (!pos) return null

  const creds = decryptJSON(pos.encryptedCredentials) || {}
  return {
    posType: pos.posType,
    accessToken: decrypt(pos.oauthAccessToken),
    refreshToken: decrypt(pos.oauthRefreshToken),
    tokenExpiresAt: pos.oauthTokenExpiresAt,
    locationId: pos.locationId,
    // Include Square OAuth credentials for token refresh
    clientId: process.env.SQUARE_APP_ID,
    clientSecret: process.env.SQUARE_APP_SECRET,
    ...creds
  }
}

// Helper: strip secrets from POSConfig before returning to client
function sanitize(pos) {
  if (!pos) return null
  const { encryptedCredentials, oauthAccessToken, oauthRefreshToken, webhookSecret, ...safe } = pos
  return {
    ...safe,
    hasCredentials: !!(encryptedCredentials || oauthAccessToken),
    hasWebhookSecret: !!webhookSecret
  }
}

// ── GET /api/clients/:clientId/pos ───────────────────────────────────────────
router.get('/', async (req, res) => {
  try {
    const pos = await prisma.pOSConfig.findUnique({
      where: { clientId: req.params.clientId },
      include: {
        menuSyncLogs: { orderBy: { createdAt: 'desc' }, take: 5 },
        _count: { select: { orderPushQueue: true } }
      }
    })
    res.json(sanitize(pos))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── POST /api/clients/:clientId/pos ──────────────────────────────────────────
// Create or update POS type selection
router.post('/', async (req, res) => {
  try {
    const { posType = 'none' } = req.body
    const clientId = req.params.clientId

    const pos = await prisma.pOSConfig.upsert({
      where: { clientId },
      update: { posType, connected: false, updatedAt: new Date() },
      create: { clientId, posType, connected: false }
    })
    res.json(sanitize(pos))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── POST /api/clients/:clientId/pos/save-credentials ─────────────────────────
// Save API key credentials (Abacus, Lightspeed, Revel) or manual OAuth tokens
router.post('/save-credentials', async (req, res) => {
  try {
    const { apiKey, apiSecret, storeId, baseUrl, accessToken, locationId, posType: bodyPosType } = req.body
    const clientId = req.params.clientId

    const creds = { apiKey, apiSecret, storeId, baseUrl }
    const credData = {
      encryptedCredentials: encryptJSON(creds),
      updatedAt: new Date(),
      ...(accessToken ? { oauthAccessToken: encrypt(accessToken) } : {}),
      ...(locationId  ? { locationId } : {})
    }

    const existing = await prisma.pOSConfig.findUnique({ where: { clientId } })
    const updated = existing
      ? await prisma.pOSConfig.update({ where: { clientId }, data: credData })
      : await prisma.pOSConfig.create({ data: { clientId, posType: bodyPosType || 'square', connected: false, ...credData } })
    res.json(sanitize(updated))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── POST /api/clients/:clientId/pos/test ────────────────────────────────────
router.post('/test', async (req, res) => {
  try {
    const clientId = req.params.clientId
    const adapterConfig = await loadAdapterConfig(clientId)
    if (!adapterConfig) return res.status(404).json({ error: 'POS not configured' })

    const adapter = getAdapter(adapterConfig)
    const start = Date.now()
    await adapter.testConnection()
    const latencyMs = Date.now() - start

    await prisma.pOSConfig.update({
      where: { clientId },
      data: { connected: true, connectionVerifiedAt: new Date() }
    })

    res.json({ success: true, latencyMs })
  } catch (err) {
    await prisma.pOSConfig.update({
      where: { clientId: req.params.clientId },
      data: { connected: false }
    }).catch(() => {})
    res.status(400).json({ success: false, error: err.message })
  }
})

// ── POST /api/clients/:clientId/pos/connect ──────────────────────────────────
// Connect with credentials (API-key POS or manual OAuth token entry)
router.post('/connect', async (req, res) => {
  try {
    const clientId = req.params.clientId
    const pos = await prisma.pOSConfig.findUnique({ where: { clientId } })
    if (!pos) return res.status(404).json({ error: 'POS not configured' })

    const creds = decryptJSON(pos.encryptedCredentials) || {}
    const adapterConfig = {
      posType: pos.posType,
      accessToken: decrypt(pos.oauthAccessToken),
      locationId: pos.locationId,
      ...creds
    }

    const adapter = getAdapter(adapterConfig)
    const result = await adapter.connect(adapterConfig)

    await prisma.pOSConfig.update({
      where: { clientId },
      data: {
        connected: true,
        connectionVerifiedAt: new Date(),
        locationId: result.locationId || pos.locationId,
        locationName: result.locationName || pos.locationName,
        updatedAt: new Date()
      }
    })

    // Kick off initial menu sync in background (don't block the connect response)
    performMenuSync(clientId, 'initial').catch(e =>
      console.warn(`[POS] Initial menu sync failed for ${clientId}:`, e.message)
    )

    res.json({ success: true, locationId: result.locationId, locationName: result.locationName, initialSyncQueued: true })
  } catch (err) {
    res.status(400).json({ success: false, error: err.message })
  }
})

// ── POST /api/clients/:clientId/pos/sync-menu ────────────────────────────────
router.post('/sync-menu', async (req, res) => {
  try {
    const clientId = req.params.clientId
    const pos = await prisma.pOSConfig.findUnique({ where: { clientId } })
    if (!pos) return res.status(404).json({ error: 'POS not configured' })
    if (!pos.connected) return res.status(400).json({ error: 'POS is not connected' })

    // Rate limit: max 1 manual sync per 5 minutes
    if (pos.lastMenuSyncAt) {
      const msSinceLast = Date.now() - new Date(pos.lastMenuSyncAt).getTime()
      if (msSinceLast < 5 * 60 * 1000) {
        const waitSec = Math.ceil((5 * 60 * 1000 - msSinceLast) / 1000)
        return res.status(429).json({ error: `Please wait ${waitSec}s before syncing again` })
      }
    }

    const result = await performMenuSync(clientId, 'manual')
    res.json({ success: true, ...result })
  } catch (err) {
    console.error('Menu sync error:', err)
    const pos = await prisma.pOSConfig.findUnique({ where: { clientId: req.params.clientId } }).catch(() => null)
    if (pos) {
      await prisma.menuSyncLog.create({
        data: {
          clientId: req.params.clientId,
          posConfigId: pos.id,
          syncType: 'manual',
          status: 'failed',
          errorMessage: err.message
        }
      }).catch(() => {})
    }
    res.status(500).json({ error: err.message })
  }
})

// ── GET /api/clients/:clientId/pos/sync-logs ─────────────────────────────────
router.get('/sync-logs', async (req, res) => {
  try {
    const logs = await prisma.menuSyncLog.findMany({
      where: { clientId: req.params.clientId },
      orderBy: { createdAt: 'desc' },
      take: 20
    })
    res.json(logs)
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── GET /api/clients/:clientId/pos/health ────────────────────────────────────
router.get('/health', async (req, res) => {
  try {
    const clientId = req.params.clientId
    const adapterConfig = await loadAdapterConfig(clientId)
    if (!adapterConfig || adapterConfig.posType === 'none') {
      return res.json({ connected: false, posType: 'none' })
    }
    const adapter = getAdapter(adapterConfig)
    const health = await adapter.healthCheck()
    res.json({ ...health, posType: adapterConfig.posType })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── PATCH /api/clients/:clientId/pos/settings ────────────────────────────────
// Update autoSyncEnabled, webhookEnabled, and other user-configurable settings
router.patch('/settings', async (req, res) => {
  try {
    const clientId = req.params.clientId
    const { autoSyncEnabled, webhookEnabled, webhookSecret, settings } = req.body

    const data = {}
    if (typeof autoSyncEnabled === 'boolean') data.autoSyncEnabled = autoSyncEnabled
    if (typeof webhookEnabled === 'boolean') data.webhookEnabled = webhookEnabled
    if (typeof webhookSecret === 'string') data.webhookSecret = webhookSecret || null
    if (settings && typeof settings === 'object') data.settings = settings

    const updated = await prisma.pOSConfig.update({
      where: { clientId },
      data: { ...data, updatedAt: new Date() }
    })
    res.json(sanitize(updated))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── DELETE /api/clients/:clientId/pos ────────────────────────────────────────
router.delete('/', async (req, res) => {
  try {
    const clientId = req.params.clientId
    await prisma.pOSConfig.update({
      where: { clientId },
      data: {
        connected: false,
        oauthAccessToken: null,
        oauthRefreshToken: null,
        oauthTokenExpiresAt: null,
        encryptedCredentials: null,
        locationId: null,
        locationName: null
      }
    })
    res.json({ success: true })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── POST /api/clients/:clientId/pos/oauth/square/callback ────────────────────
// Square OAuth callback handler
router.post('/oauth/square/callback', async (req, res) => {
  try {
    const { code } = req.body
    const clientId = req.params.clientId
    if (!code) return res.status(400).json({ error: 'Authorization code is required' })

    const SquareAdapter = require('../pos-adapters/square-adapter')
    const adapter = new SquareAdapter({ sandbox: process.env.NODE_ENV !== 'production' })

    const tokens = await adapter.exchangeCode(
      code,
      process.env.SQUARE_APP_ID,
      process.env.SQUARE_APP_SECRET,
      process.env.SQUARE_REDIRECT_URI
    )

    const pos = await prisma.pOSConfig.upsert({
      where: { clientId },
      update: {
        oauthAccessToken: encrypt(tokens.accessToken),
        oauthRefreshToken: tokens.refreshToken ? encrypt(tokens.refreshToken) : null,
        oauthTokenExpiresAt: tokens.expiresAt ? new Date(tokens.expiresAt) : null,
        posType: 'square',
        connected: false,
        updatedAt: new Date()
      },
      create: {
        clientId,
        posType: 'square',
        oauthAccessToken: encrypt(tokens.accessToken),
        oauthRefreshToken: tokens.refreshToken ? encrypt(tokens.refreshToken) : null,
        oauthTokenExpiresAt: tokens.expiresAt ? new Date(tokens.expiresAt) : null,
        connected: false
      }
    })

    // Auto-test connection and get location
    const sqAdapter = new SquareAdapter({ accessToken: tokens.accessToken })
    const result = await sqAdapter.connect({ accessToken: tokens.accessToken })

    await prisma.pOSConfig.update({
      where: { clientId },
      data: {
        connected: true,
        connectionVerifiedAt: new Date(),
        locationId: result.locationId,
        locationName: result.locationName
      }
    })

    // Kick off initial menu sync in background (don't block the OAuth response)
    performMenuSync(clientId, 'initial').catch(e =>
      console.warn(`[POS] Initial menu sync failed for ${clientId}:`, e.message)
    )

    res.json({ success: true, locationId: result.locationId, locationName: result.locationName, initialSyncQueued: true })
  } catch (err) {
    res.status(400).json({ success: false, error: err.message })
  }
})

module.exports = router
module.exports.performMenuSync = performMenuSync
