const BasePOSAdapter = require('./base-adapter')

const SQUARE_BASE = 'https://connect.squareup.com'
const SQUARE_SANDBOX = 'https://connect.squareupsandbox.com'

/**
 * Square POS Adapter
 * Docs: https://developer.squareup.com/reference/square
 */
class SquareAdapter extends BasePOSAdapter {
  constructor(config) {
    super(config)
    this.accessToken = config.accessToken || ''
    this.locationId = config.locationId || ''
    this.sandbox = config.sandbox || process.env.NODE_ENV !== 'production'
    this.base = this.sandbox ? SQUARE_SANDBOX : SQUARE_BASE
  }

  _authHeaders() {
    return this._headers({ Authorization: `Bearer ${this.accessToken}` })
  }

  // ── Connection ────────────────────────────────────────────────────────────
  async testConnection() {
    if (!this.accessToken) throw new Error('Access token is required')
    const data = await this._fetch(`${this.base}/v2/merchants/me`, {
      headers: this._authHeaders()
    })
    return !!data.merchant
  }

  async connect(credentials) {
    this.accessToken = credentials.accessToken
    this.locationId = credentials.locationId || this.locationId
    const ok = await this.testConnection()
    if (!ok) throw new Error('Square connection test failed')

    const locations = await this._fetch(`${this.base}/v2/locations`, {
      headers: this._authHeaders()
    })
    const loc = (locations.locations || []).find(l => l.id === this.locationId) || locations.locations?.[0]
    return {
      success: true,
      locationId: loc?.id,
      locationName: loc?.name,
      merchantId: loc?.merchant_id
    }
  }

  isTokenValid() {
    // Square access tokens don't have a fixed expiry — revocation is detected via 401
    return !!this.accessToken
  }

  // ── Menu ──────────────────────────────────────────────────────────────────
  async fetchRawMenu() {
    if (!this.accessToken) throw new Error('Not connected')
    const data = await this._fetch(
      `${this.base}/v2/catalog/list?types=ITEM,CATEGORY,MODIFIER_LIST,IMAGE`,
      { headers: this._authHeaders() }
    )
    return data.objects || []
  }

  mapMenuToDineDesk(rawObjects) {
    const categories = {}
    const images = {}
    const modifierLists = {}

    for (const obj of rawObjects) {
      if (obj.type === 'CATEGORY') {
        categories[obj.id] = obj.category_data?.name || 'Uncategorised'
      }
      if (obj.type === 'IMAGE') {
        images[obj.id] = obj.image_data?.url
      }
      if (obj.type === 'MODIFIER_LIST') {
        modifierLists[obj.id] = {
          name: obj.modifier_list_data?.name,
          selectionType: obj.modifier_list_data?.selection_type,
          options: (obj.modifier_list_data?.modifiers || []).map(m => ({
            id: m.id,
            name: m.modifier_data?.name,
            priceAdjustment: (m.modifier_data?.price_money?.amount || 0) / 100
          }))
        }
      }
    }

    const items = []
    for (const obj of rawObjects) {
      if (obj.type !== 'ITEM') continue
      const itemData = obj.item_data || {}

      const categoryId = itemData.category_id
      const category = categoryId ? (categories[categoryId] || 'Uncategorised') : 'Uncategorised'

      const imageId = itemData.image_ids?.[0]
      const imageUrl = imageId ? images[imageId] : null

      const variations = (itemData.variations || [])
      const basePrice = variations.length > 0
        ? (variations[0].item_variation_data?.price_money?.amount || 0) / 100
        : 0

      const variants = variations.length > 1
        ? variations.map(v => ({
            id: v.id,
            name: v.item_variation_data?.name,
            priceAdjustment: ((v.item_variation_data?.price_money?.amount || 0) / 100) - basePrice
          }))
        : []

      const modifierGroups = (itemData.modifier_list_info || []).map(info => {
        const list = modifierLists[info.modifier_list_id]
        if (!list) return null
        return {
          name: list.name,
          required: info.min_selected_modifiers > 0,
          minSelect: info.min_selected_modifiers || 0,
          maxSelect: info.max_selected_modifiers || 0,
          options: list.options
        }
      }).filter(Boolean)

      items.push({
        posItemId: obj.id,
        name: itemData.name || 'Unnamed Item',
        description: itemData.description || null,
        category,
        basePrice,
        variants,
        modifierGroups,
        imageUrl,
        available: !itemData.is_deleted && obj.present_at_all_locations !== false,
        posRawData: obj
      })
    }

    return items
  }

  async syncMenu() {
    const raw = await this.fetchRawMenu()
    const items = this.mapMenuToDineDesk(raw)
    return { items, rawCount: raw.length }
  }

  // ── Orders ────────────────────────────────────────────────────────────────
  async pushOrder(order) {
    if (!this.accessToken || !this.locationId) {
      throw new Error('Square adapter not fully configured')
    }

    const currency = order.currency || 'AUD'
    const isDineIn = order.orderType === 'dine_in'
    const isDelivery = order.orderType === 'delivery'

    // Option A: Square for Restaurants flag — stored in POSConfig.settings
    // When true, adds dining_option to the order (Square for Restaurants plan only)
    const squareForRestaurants = !!(order._posSettings?.squareForRestaurants)

    // Build line items
    const lineItems = []

    // Option B: Prepend a $0.00 sentinel line item for dine-in orders so the
    // table number is the FIRST thing staff see — works on ALL Square plans.
    // Kitchen display, order manager, and receipts all show line items prominently.
    if (isDineIn) {
      const tableLabel = order.tableNumber ? `TABLE ${order.tableNumber}` : 'DINE-IN'
      lineItems.push({
        name: `🍽️ ${tableLabel} — QR ORDER`,
        quantity: '1',
        base_price_money: { amount: 0, currency },
        note: order.customerName ? `Customer: ${order.customerName}` : undefined
      })
    }

    for (const item of (order.items || [])) {
      const qty = item.quantity || 1
      // Build note from selected addons/options for context
      const addonNotes = []
      if (item.selectedSize) addonNotes.push(`Size: ${item.selectedSize}`)
      if (Array.isArray(item.selectedAddons)) {
        item.selectedAddons.forEach(a => addonNotes.push(a.name || a))
      }
      const itemNote = [item.notes, ...addonNotes].filter(Boolean).join(', ')

      const lineItem = {
        name: item.name,
        quantity: String(qty),
        base_price_money: {
          amount: Math.round((item.price || 0) * 100),
          currency
        },
        note: itemNote || undefined
      }

      // Link to Square catalog item variation if we have its posItemId.
      // This enables proper inventory deduction, modifier linking, and reporting.
      if (item.posItemId) {
        lineItem.catalog_object_id = item.posItemId
        lineItem.base_price_money = undefined // let Square use the catalog price
      }

      lineItems.push(lineItem)
    }

    // Build fulfillment note — always include table + order source
    const fulfillmentNotes = []
    if (order.orderNumber) fulfillmentNotes.push(`DineDesk #${order.orderNumber}`)
    if (isDineIn && order.tableNumber) fulfillmentNotes.push(`Table ${order.tableNumber}`)
    if (!isDineIn && order.tableNumber) fulfillmentNotes.push(`Table ${order.tableNumber}`)
    if (order.notes) fulfillmentNotes.push(order.notes)
    const fulfillmentNote = fulfillmentNotes.join(' · ')

    // Determine fulfillment type
    const fulfillmentType = isDelivery ? 'DELIVERY' : 'PICKUP'

    // Build fulfillment
    const fulfillment = {
      type: fulfillmentType,
      state: 'PROPOSED'
    }

    if (!isDelivery) {
      fulfillment.pickup_details = {
        recipient: {
          display_name: order.customerName || 'Guest',
          phone_number: order.customerPhone || undefined,
          email_address: order.customerEmail || undefined
        },
        note: isDineIn
          ? `DINE-IN · ${order.tableNumber ? `Table ${order.tableNumber}` : 'No table'}${order.notes ? ` · ${order.notes}` : ''}`
          : (fulfillmentNote || undefined),
        schedule_type: order.pickupTime ? 'SCHEDULED' : 'ASAP',
        pickup_at: order.pickupTime ? new Date(order.pickupTime).toISOString() : undefined,
        is_curbside_pickup: false
      }
    } else {
      fulfillment.delivery_details = {
        recipient: {
          display_name: order.customerName || 'Guest',
          phone_number: order.customerPhone || undefined,
          email_address: order.customerEmail || undefined
        },
        note: fulfillmentNote || undefined,
        schedule_type: order.pickupTime ? 'SCHEDULED' : 'ASAP',
        deliver_at: order.pickupTime ? new Date(order.pickupTime).toISOString() : undefined
      }
    }

    // Order-level note — shown at the top of the order in Square dashboard
    const orderNote = isDineIn
      ? `[DINE-IN · TABLE ${order.tableNumber || '?'}] DineDesk QR Order #${order.orderNumber}${order.notes ? ` — ${order.notes}` : ''}`
      : `DineDesk Order #${order.orderNumber}${order.notes ? ` — ${order.notes}` : ''}`

    const orderPayload = {
      location_id: this.locationId,
      reference_id: `DD-${order.orderNumber || order.id}`,
      line_items: lineItems,
      fulfillments: [fulfillment],
      note: orderNote,
      metadata: {
        dinedesk_order_id: order.id,
        dinedesk_order_number: String(order.orderNumber || ''),
        order_type: order.orderType || 'pickup',
        ...(order.tableNumber ? { table_number: String(order.tableNumber) } : {}),
        source: 'dinedesk_qr'
      }
    }

    // Option A: Square for Restaurants — add dining_option for proper dine-in routing
    // Only sent when client has Square for Restaurants plan (set in POS settings)
    if (isDineIn && squareForRestaurants) {
      orderPayload.dining_option = {
        name: 'Dine In'
      }
    }

    const payload = {
      idempotency_key: `dinedesk-${order.id}-${Date.now()}`,
      order: orderPayload
    }

    let result
    try {
      result = await this._fetch(`${this.base}/v2/orders`, {
        method: 'POST',
        headers: this._authHeaders(),
        body: JSON.stringify(payload)
      })
    } catch (err) {
      // T7: Stale posItemId — Square returns 404 or CATALOG_OBJECT_NOT_FOUND when a
      // catalog item was deleted in Square after the customer added it to their cart.
      // Strip all catalog_object_id fields and retry as freeform line items so the
      // order still reaches the kitchen rather than silently failing.
      const isStaleId = err.status === 404 ||
        (err.message && err.message.includes('CATALOG_OBJECT_NOT_FOUND')) ||
        (err.message && err.message.includes('catalog_object_id'))

      if (isStaleId && payload.order.line_items.some(li => li.catalog_object_id)) {
        console.warn(`[Square] Stale catalog_object_id on order ${order.id} — retrying without catalog linking`)
        payload.order.line_items = payload.order.line_items.map(li => {
          const { catalog_object_id, ...rest } = li
          // Restore base_price_money from the order item if it was cleared
          if (!rest.base_price_money) {
            const origItem = (order.items || []).find(i => i.name === rest.name)
            rest.base_price_money = {
              amount: Math.round(((origItem?.price) || 0) * 100),
              currency: order.currency || 'AUD'
            }
          }
          return rest
        })
        payload.idempotency_key = `dinedesk-${order.id}-retry-${Date.now()}`
        result = await this._fetch(`${this.base}/v2/orders`, {
          method: 'POST',
          headers: this._authHeaders(),
          body: JSON.stringify(payload)
        })
      } else {
        throw err
      }
    }

    return {
      success: true,
      posOrderId: result.order?.id,
      posOrderVersion: result.order?.version
    }
  }

  async getOrderStatus(posOrderId) {
    const data = await this._fetch(`${this.base}/v2/orders/${posOrderId}`, {
      headers: this._authHeaders()
    })
    const squareState = data.order?.state
    const statusMap = {
      OPEN: 'sent_to_pos',
      IN_PROGRESS: 'preparing',
      COMPLETED: 'completed',
      CANCELED: 'cancelled'
    }
    return { posStatus: squareState, dinedeskStatus: statusMap[squareState] || 'sent_to_pos' }
  }

  async cancelOrder(posOrderId) {
    // Square requires updating fulfillment state to cancel
    const data = await this._fetch(`${this.base}/v2/orders/${posOrderId}`, {
      headers: this._authHeaders()
    })
    await this._fetch(`${this.base}/v2/orders/${posOrderId}`, {
      method: 'PUT',
      headers: this._authHeaders(),
      body: JSON.stringify({
        idempotency_key: `cancel-${posOrderId}-${Date.now()}`,
        order: { version: data.order.version, state: 'CANCELED', location_id: this.locationId }
      })
    })
    return { success: true }
  }

  // ── OAuth helpers (used by POS route) ─────────────────────────────────────
  getAuthUrl(clientId, redirectUri, state) {
    const base = this.sandbox
      ? 'https://connect.squareupsandbox.com/oauth2/authorize'
      : 'https://connect.squareup.com/oauth2/authorize'
    const params = new URLSearchParams({
      client_id: clientId,
      scope: 'MERCHANT_PROFILE_READ ITEMS_READ ORDERS_WRITE ORDERS_READ INVENTORY_READ',
      session: 'false',
      redirect_uri: redirectUri,
      state
    })
    return `${base}?${params}`
  }

  async exchangeCode(code, clientId, clientSecret, redirectUri) {
    const base = this.sandbox ? SQUARE_SANDBOX : SQUARE_BASE
    const data = await this._fetch(`${base}/oauth2/token`, {
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri
      })
    })
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: data.expires_at
    }
  }

  async refreshToken() {
    if (!this.config.refreshToken) {
      throw new Error('No refresh token available')
    }
    const base = this.sandbox ? SQUARE_SANDBOX : SQUARE_BASE
    const data = await this._fetch(`${base}/oauth2/token`, {
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify({
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        grant_type: 'refresh_token',
        refresh_token: this.config.refreshToken
      })
    })
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: data.expires_at
    }
  }

  isTokenValid() {
    // Check if token is expired (with 5 min buffer)
    if (this.config.tokenExpiresAt) {
      const expiry = new Date(this.config.tokenExpiresAt)
      const now = new Date()
      const buffer = 5 * 60 * 1000 // 5 minutes
      return now.getTime() < (expiry.getTime() - buffer)
    }
    return !!this.accessToken
  }
}

module.exports = SquareAdapter
