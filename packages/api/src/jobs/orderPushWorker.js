const { prisma } = require('../lib/prisma')
const { getAdapter } = require('../pos-adapters')
const { decrypt, decryptJSON } = require('../lib/encryption')

// Retry delay schedule: attempt 2→10s, 3→30s, 4→60s
const RETRY_DELAYS_MS = [0, 10_000, 30_000, 60_000]

function retryDelayMs(attemptNumber) {
  return RETRY_DELAYS_MS[attemptNumber - 1] ?? 60_000
}

/**
 * Handle P1017 connection errors by forcing Prisma reconnect
 * Railway and similar platforms close idle connections
 */
async function handleConnectionError(err) {
  if (err.code === 'P1017' || err.message?.includes('closed the connection')) {
    try {
      await prisma.$disconnect()
      await prisma.$connect()
      return true
    } catch (reconnectErr) {
      console.error('[OrderPushWorker] Reconnect failed:', reconnectErr.message)
      return false
    }
  }
  return false
}

async function processOrderPushQueue() {
  let processed = 0
  try {
    const jobs = await prisma.orderPushQueue.findMany({
      where: {
        status: 'pending',
        nextRetryAt: { lte: new Date() }
      },
      take: 10,
      orderBy: { nextRetryAt: 'asc' }
    })

    for (const job of jobs) {
      await processSingleJob(job)
      processed++
    }
  } catch (err) {
    const reconnected = await handleConnectionError(err)
    if (!reconnected) {
      console.error('[OrderPushWorker] Queue processing error:', err)
    }
  }
  return processed
}

async function processSingleJob(job) {
  // Mark as processing to prevent duplicate pickup
  await prisma.orderPushQueue.update({
    where: { id: job.id },
    data: { status: 'processing' }
  })

  try {
    // Load order
    const order = await prisma.order.findUnique({ where: { id: job.orderId } })
    if (!order) {
      await prisma.orderPushQueue.update({
        where: { id: job.id },
        data: { status: 'abandoned', processedAt: new Date(), lastError: 'Order not found' }
      })
      return
    }

    // Load POS config + decrypt
    const pos = await prisma.pOSConfig.findUnique({ where: { id: job.posConfigId } })
    if (!pos || !pos.connected) {
      throw new Error('POS not connected')
    }

    const creds = decryptJSON(pos.encryptedCredentials) || {}
    const adapterConfig = {
      posType: pos.posType,
      accessToken: decrypt(pos.oauthAccessToken),
      refreshToken: decrypt(pos.oauthRefreshToken),
      tokenExpiresAt: pos.oauthTokenExpiresAt,
      locationId: pos.locationId,
      ...creds
    }

    const adapter = getAdapter(adapterConfig)

    // Enrich order items with posItemId from MenuItem table for catalog linking
    const rawItems = Array.isArray(order.items) ? order.items : []
    const itemNames = [...new Set(rawItems.map(i => i.name).filter(Boolean))]
    const menuItems = itemNames.length > 0
      ? await prisma.menuItem.findMany({
          where: { clientId: order.clientId, name: { in: itemNames }, posItemId: { not: null } },
          select: { name: true, posItemId: true }
        })
      : []
    const posIdByName = {}
    for (const mi of menuItems) posIdByName[mi.name] = mi.posItemId

    const enrichedItems = rawItems.map(item => ({
      ...item,
      posItemId: item.posItemId || posIdByName[item.name] || null
    }))

    // Build order payload
    const orderPayload = {
      id: order.id,
      orderNumber: order.orderNumber,
      customerName: order.customerName,
      customerEmail: order.customerEmail,
      customerPhone: order.customerPhone,
      items: enrichedItems,
      subtotal: order.subtotal,
      tax: order.taxAmount,
      total: order.total,
      deliveryFee: order.deliveryFee || 0,
      orderType: order.orderType,
      paymentMethod: order.paymentMethod,
      paymentStatus: order.paymentStatus,
      notes: order.note,
      currency: order.currency || 'AUD',
      pickupTime: order.pickupTime || null,
      tableNumber: order.tableNumber || null,
      _posSettings: pos.settings || {}
    }

    const result = await adapter.pushOrder(orderPayload)

    // Success
    await Promise.all([
      prisma.orderPushQueue.update({
        where: { id: job.id },
        data: { status: 'success', processedAt: new Date() }
      }),
      prisma.order.update({
        where: { id: order.id },
        data: {
          posOrderId: result.posOrderId,
          status: 'accepted',
          posPushAttempts: job.attemptNumber
        }
      }),
      prisma.pOSConfig.update({
        where: { id: pos.id },
        data: { lastOrderPushAt: new Date() }
      })
    ])
  } catch (err) {
    console.error(`[OrderPushWorker] Job ${job.id} attempt ${job.attemptNumber} failed:`, err.message)

    const nextAttempt = job.attemptNumber + 1
    const isAbandoned = nextAttempt > job.maxAttempts

    if (isAbandoned) {
      // All retries exhausted
      await Promise.all([
        prisma.orderPushQueue.update({
          where: { id: job.id },
          data: {
            status: 'abandoned',
            lastError: err.message,
            processedAt: new Date()
          }
        }),
        prisma.order.update({
          where: { id: job.orderId },
          data: {
            status: 'new', // Fall back to dashboard-only mode
            posPushLastError: err.message,
            posPushAttempts: job.attemptNumber
          }
        }).catch(() => {})
      ])
      console.warn(`[OrderPushWorker] Order ${job.orderId} permanently failed after ${job.attemptNumber} attempts`)
    } else {
      const delayMs = retryDelayMs(nextAttempt)
      await prisma.orderPushQueue.update({
        where: { id: job.id },
        data: {
          status: 'pending',
          attemptNumber: nextAttempt,
          nextRetryAt: new Date(Date.now() + delayMs),
          lastError: err.message
        }
      })
    }
  }
}

/**
 * Enqueue an order for POS push.
 * Called from orders.js after order creation.
 */
async function enqueueOrderPush(orderId, clientId) {
  try {
    const pos = await prisma.pOSConfig.findUnique({ where: { clientId } })
    if (!pos || !pos.connected || pos.posType === 'none') return null

    const job = await prisma.orderPushQueue.create({
      data: {
        orderId,
        clientId,
        posConfigId: pos.id,
        posType: pos.posType,
        status: 'pending',
        nextRetryAt: new Date()
      }
    })
    return job
  } catch (err) {
    console.error('[OrderPushWorker] Enqueue error:', err)
    return null
  }
}

module.exports = { processOrderPushQueue, enqueueOrderPush }
