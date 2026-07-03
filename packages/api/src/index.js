process.on('uncaughtException', (err) => { console.error('UNCAUGHT EXCEPTION:', err); process.exit(1) })
process.on('unhandledRejection', (err) => { console.error('UNHANDLED REJECTION:', err); process.exit(1) })
require('dotenv').config({ path: require('path').join(__dirname, '../.env') })
const express = require('express')
const cors = require('cors')
const compression = require('compression')
const http = require('http')
const { Server: SocketIOServer } = require('socket.io')
const path = require('path')
const { prisma } = require('./lib/prisma')

const app = express()
const httpServer = http.createServer(app)
const PORT = process.env.PORT || 3001

// ── Socket.io setup ─────────────────────────────────────────────
const io = new SocketIOServer(httpServer, {
  cors: {
    origin: process.env.NODE_ENV === 'production'
      ? (process.env.CORS_ORIGINS ? process.env.CORS_ORIGINS.split(',').map(s => s.trim()) : /\.netlify\.app$/)
      : ['http://localhost:5173', 'http://localhost:5174', 'http://localhost:3000'],
    credentials: true
  },
  transports: ['websocket', 'polling']
})

io.on('connection', (socket) => {
  // Client joins a room scoped to their clientId
  socket.on('join-client', (clientId) => {
    socket.join(`client-${clientId}`)
  })
  socket.on('leave-client', (clientId) => {
    socket.leave(`client-${clientId}`)
  })
  // Customer joins a room scoped to their specific order (for live status updates)
  socket.on('join-order', (orderId) => {
    socket.join(`order:${orderId}`)
  })
  socket.on('leave-order', (orderId) => {
    socket.leave(`order:${orderId}`)
  })
})

// Export io so routes can broadcast events
module.exports.io = io

// Trust proxy only in production (Railway deployment)
// Required for rate limiting behind proxy, but not needed in local development
if (process.env.NODE_ENV === 'production') {
  app.set('trust proxy', 1)
}

const corsOrigins = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(',').map(s => s.trim()).filter(Boolean)
  : process.env.NODE_ENV === 'production'
    ? [] // Require explicit CORS origins in production
    : [
        'http://localhost:5173',
        'http://localhost:5174',
        'http://localhost:3001',
        'http://localhost:3000'
      ]

// Validate CORS origins in production
if (process.env.NODE_ENV === 'production' && corsOrigins.length === 0) {
  console.warn('⚠️  WARNING: CORS_ORIGINS not set in production. Only Netlify domains and same-origin requests will be allowed.')
}

app.use(cors({
  origin: (origin, callback) => {
    // In production, require explicit CORS origins or Netlify domains
    if (process.env.NODE_ENV === 'production') {
      const isNetlify = origin && origin.endsWith('.netlify.app')
      const isConfigured = corsOrigins.includes(origin)
      const isSameOrigin = !origin // Allow requests with no origin (server-to-server, mobile apps)
      
      if (isNetlify || isConfigured || isSameOrigin) {
        callback(null, true)
      } else {
        console.warn(`🚫 CORS blocked request from origin: ${origin}`)
        callback(new Error(`CORS: Origin ${origin} not allowed`))
      }
    } else {
      // In development, allow all origins
      callback(null, true)
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}))
app.use(compression())
app.use(express.json({ limit: '10mb' }))
app.use(express.urlencoded({ extended: true }))

// Serve local uploads (fallback when R2 not configured)
app.use('/uploads', express.static(path.join(__dirname, '../uploads')))

app.get('/health', (req, res) => {
  res.json({ status: 'OK', timestamp: new Date().toISOString() })
})

app.get('/test', (req, res) => {
  res.json({ 
    message: 'API is working', 
    timestamp: new Date().toISOString(),
    env: {
      hasGooglePlacesKey: !!process.env.GOOGLE_PLACES_API_KEY,
      NODE_ENV: process.env.NODE_ENV
    }
  })
})

// AUTOMATIC ORDER STATUS UPDATES
// Run every minute to update order statuses based on elapsed time
const { updateOrderStatuses } = require('./jobs/updateOrderStatus')
setInterval(async () => {
  await updateOrderStatuses()
}, 60000) // 60 seconds

// POS ORDER PUSH WORKER
// Process pending order push queue every 5 seconds
const { processOrderPushQueue } = require('./jobs/orderPushWorker')
setInterval(async () => {
  await processOrderPushQueue()
}, 5000)

// NIGHTLY MENU SYNC WORKER
// Checks every minute; fires once at midnight for all auto-sync-enabled POS clients
const { runNightlyMenuSync } = require('./jobs/menuSyncWorker')
setInterval(async () => {
  await runNightlyMenuSync()
}, 60000)

// POS ORDER STATUS WORKER
// Polls POS every 30s for live order status → updates DineDesk + notifies customer
// Also handles cancellations from POS + auto-refunds via Stripe
const { pollPOSOrderStatuses, setSocketIO } = require('./jobs/posOrderStatusWorker')
setSocketIO(io)
setInterval(async () => {
  await pollPOSOrderStatuses()
}, 30000)

// CORE ROUTES - LOGIN & USERS WORK
app.use('/api/auth', require('./routes/auth'))
app.use('/api/users', require('./routes/users'))
app.use('/api/clients/:clientId/connect', require('./routes/stripeConnect')) // Stripe Connect onboarding (must be before generic /api/clients)
app.use('/api/clients', require('./routes/clients'))
app.use('/api/clients', require('./routes/menuItems')) // Handles /api/clients/:clientId/menu-items and menu-categories
app.use('/api/clients', require('./routes/bookings')) // Handles /api/clients/:clientId/bookings
app.use('/api/clients', require('./routes/orders')) // Handles /api/clients/:clientId/orders
app.use('/api/clients', require('./routes/tables')) // Handles /api/clients/:clientId/locations/:locationId/tables
app.use('/api', require('./routes/tables')) // Handles /api/qr/:clientId/:locationId/:tableNumber (public QR lookup)
app.use('/api/clients/:clientId/pos', require('./routes/pos')) // POS Integration
app.use('/api/loyalty', require('./routes/loyalty'))
app.use('/api/enquiries', require('./routes/enquiries'))

// GROUPS ROUTE - for organizing sites
app.use('/api/groups', require('./routes/groups'))

// ACTIVITY LOG ROUTE - for site admin dashboard
app.use('/api/activity', require('./routes/activityLog'))

// PLATFORM SETTINGS ROUTE
app.use('/api/platform', require('./routes/platform'))

// ONBOARDING PDF PARSE ROUTE
app.use('/api/onboarding', require('./routes/onboarding'))

// CATCH 404 BEFORE WILD CARDS
app.use((req, res) => res.status(404).json({ error: 'Endpoint not found' }))

app.use((err, req, res, next) => {
  console.error(err.stack)
  res.status(500).json({ error: 'Server error' })
})

// Connect to database before starting server
async function startServer() {
  try {
    await prisma.$connect()
  } catch (err) {
    console.error('Failed to connect to database:', err.message)
    process.exit(1)
  }

  httpServer.listen(PORT, () => {
    console.log(`API Server running on http://localhost:${PORT}`)
  })
}

startServer()
