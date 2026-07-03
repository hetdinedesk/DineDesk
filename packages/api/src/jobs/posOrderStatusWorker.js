/**
 * POS Order Status Worker
 *
 * Feature 1 — Status polling:
 *   Every 30s, polls the POS for every DineDesk order that has a posOrderId
 *   and is not yet terminal (completed/cancelled/refunded). Maps POS state
 *   → DineDesk status and emits a socket event so the customer page updates
 *   in real time without a page refresh.
 *
 * Feature 3 — Cancellation sync + refund:
 *   When POS reports CANCELED, marks the DineDesk order cancelled and
 *   automatically issues a Stripe refund if the order was paid online.
 */

const { prisma } = require('../lib/prisma')
const { getAdapter } = require('../pos-adapters')
const { decrypt, decryptJSON } = require('../lib/encryption')
const Stripe = require('stripe')

// Statuses that are terminal — no need to poll further
const TERMINAL_STATUSES = new Set(['completed', 'cancelled', 'refunded', 'rejected'])

// Don't poll orders older than 6 hours (they're definitely done)
const MAX_ORDER_AGE_MS = 6 * 60 * 60 * 1000

// Avoid hammering POS — only re-check an order if last check was >25s ago
const MIN_POLL_INTERVAL_MS = 25_000

let io = null // Socket.io instance — injected from index.js

function setSocketIO(socketInstance) {
  io = socketInstance
}

async function pollPOSOrderStatuses() {
  try {
    const cutoff = new Date(Date.now() - MAX_ORDER_AGE_MS)

    // Find all orders that:
    // - have a posOrderId (were successfully pushed to POS)
    // - are not in a terminal status
    // - were created within the last 6 hours
    // - haven't been checked in the last 25s (or never checked)
    const orders = await prisma.order.findMany({
      where: {
        posOrderId: { not: null },
        status: { notIn: ['completed', 'cancelled', 'refunded', 'rejected'] },
        createdAt: { gte: cutoff },
        OR: [
          { posStatusLastCheckedAt: null },
          { posStatusLastCheckedAt: { lte: new Date(Date.now() - MIN_POLL_INTERVAL_MS) } }
        ]
      },
      select: {
        id: true,
        clientId: true,
        status: true,
        posOrderId: true,
        paymentStatus: true,
        stripePaymentIntentId: true,
        orderNumber: true,
        customerEmail: true
      },
      take: 50 // cap per run — prevents thundering herd on startup
    })

    if (orders.length === 0) return

    // Group by clientId to load POS config once per client
    const byClient = {}
    for (const order of orders) {
      if (!byClient[order.clientId]) byClient[order.clientId] = []
      byClient[order.clientId].push(order)
    }

    for (const [clientId, clientOrders] of Object.entries(byClient)) {
      let adapter
      let pos
      try {
        pos = await prisma.pOSConfig.findUnique({ where: { clientId } })
        if (!pos || !pos.connected || pos.posType === 'none') continue

        const creds = decryptJSON(pos.encryptedCredentials) || {}
        const adapterConfig = {
          posType: pos.posType,
          accessToken: decrypt(pos.oauthAccessToken),
          refreshToken: decrypt(pos.oauthRefreshToken),
          tokenExpiresAt: pos.oauthTokenExpiresAt,
          locationId: pos.locationId,
          ...creds
        }
        adapter = getAdapter(adapterConfig)
      } catch (err) {
        console.error(`[POSStatus] Failed to load adapter for ${clientId}: ${err.message}`)
        continue
      }

      for (const order of clientOrders) {
        try {
          // Mark as checked immediately (even if the poll fails) to prevent retry storm
          await prisma.order.update({
            where: { id: order.id },
            data: { posStatusLastCheckedAt: new Date() }
          })

          const { dinedeskStatus, posStatus } = await adapter.getOrderStatus(order.posOrderId)

          // No change — skip DB write + socket
          if (!dinedeskStatus || dinedeskStatus === order.status) continue

          console.log(`[POSStatus] Order ${order.orderNumber} (${order.id}): ${order.status} → ${dinedeskStatus} (POS: ${posStatus})`)

          if (dinedeskStatus === 'cancelled') {
            // Feature 3: POS cancelled the order — sync to DineDesk + refund if paid
            await handleCancellation(order, clientId, pos)
          } else {
            // Feature 1: Normal status progression
            const timestamps = {}
            if (dinedeskStatus === 'preparing') timestamps.preparingAt = new Date()
            if (dinedeskStatus === 'ready') timestamps.readyAt = new Date()
            if (dinedeskStatus === 'completed') timestamps.completedAt = new Date()

            await prisma.order.update({
              where: { id: order.id },
              data: { status: dinedeskStatus, ...timestamps }
            })

            // Emit socket event so customer page updates without refresh
            emitOrderStatusUpdate(clientId, order.id, dinedeskStatus, order.orderNumber)
          }
        } catch (err) {
          // Per-order error — don't abort other orders for this client
          console.error(`[POSStatus] Order ${order.id} poll failed: ${err.message}`)
        }
      }
    }
  } catch (err) {
    console.error('[POSStatus] Worker error:', err.message)
  }
}

// ── Feature 3: Cancellation sync + automatic Stripe refund ───────────────────
async function handleCancellation(order, clientId, pos) {
  const now = new Date()

  await prisma.order.update({
    where: { id: order.id },
    data: {
      status: 'cancelled',
      updatedAt: now
    }
  })

  console.log(`[POSStatus] Order ${order.orderNumber} cancelled by POS`)

  // Issue Stripe refund if the order was paid online
  if (order.paymentStatus === 'paid' && order.stripePaymentIntentId) {
    try {
      const stripe = await resolveStripe(clientId)
      if (stripe) {
        await stripe.refunds.create({ payment_intent: order.stripePaymentIntentId })

        await prisma.order.update({
          where: { id: order.id },
          data: { paymentStatus: 'refunded' }
        })

        console.log(`[POSStatus] Refund issued for order ${order.orderNumber} (PI: ${order.stripePaymentIntentId})`)
        emitOrderStatusUpdate(clientId, order.id, 'cancelled', order.orderNumber, { refunded: true })
      }
    } catch (refundErr) {
      console.error(`[POSStatus] Refund failed for order ${order.orderNumber}: ${refundErr.message}`)
      // Still emit the cancellation even if refund failed — staff need to know
      emitOrderStatusUpdate(clientId, order.id, 'cancelled', order.orderNumber, { refundFailed: true })
    }
  } else {
    // No payment to refund (cash order) — just notify
    emitOrderStatusUpdate(clientId, order.id, 'cancelled', order.orderNumber)
  }
}

// ── Stripe resolver (same pattern as payments.js) ────────────────────────────
async function resolveStripe(clientId) {
  try {
    const pg = await prisma.paymentGateway.findUnique({ where: { clientId } })
    if (!pg) return null

    if (pg.stripeAccountId && pg.stripeConnectStatus === 'connected') {
      return new Stripe(process.env.STRIPE_SECRET_KEY)
    }

    const config = pg.config || {}
    const key = pg.testMode ? config.testSecretKey : config.liveSecretKey
    if (!key) return null
    return new Stripe(key)
  } catch {
    return null
  }
}

// ── Socket emitter ────────────────────────────────────────────────────────────
function emitOrderStatusUpdate(clientId, orderId, status, orderNumber, extra = {}) {
  if (!io) return
  // Emit to the client-specific room (joined by the customer site on order placement)
  io.to(`order:${orderId}`).emit('order:status', {
    orderId,
    orderNumber,
    status,
    ...extra,
    updatedAt: new Date().toISOString()
  })
  // Also emit to the client's staff room so dashboard updates
  io.to(`client-${clientId}`).emit('order:updated', { orderId, status, orderNumber, ...extra })
}

module.exports = { pollPOSOrderStatuses, setSocketIO }
