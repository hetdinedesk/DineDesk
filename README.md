# DineDesk

A full-stack restaurant ordering and management platform with POS integration, real-time order tracking, and multi-tenant CMS.

## 🎯 Overview

DineDesk is a complete restaurant management system that enables:
- **Customers** to browse menus, place orders (pickup/delivery), and book tables
- **Restaurants** to manage menus, orders, bookings, and locations via a CMS
- **POS Integration** with Square, Toast, and Clover for seamless order syncing
- **Real-time updates** via WebSocket for live order status tracking

## 🏗️ Architecture

### Monorepo Structure

```
dinedesk/
├── packages/
│   ├── api/              # Node.js/Express backend API
│   ├── cms/              # React admin dashboard (CMS)
│   └── site-template/    # Next.js customer-facing website
└── README.md
```

### Tech Stack

**Backend (API)**
- Node.js, Express.js
- PostgreSQL with Prisma ORM
- Socket.io for real-time WebSocket communication
- Stripe Connect for payment processing
- Square/Toast/Clover POS API integrations
- Encryption (AES-256-GCM) for POS credentials

**Frontend (CMS)**
- React, Vite
- TailwindCSS, shadcn/ui components
- Lucide icons

**Frontend (Customer Site)**
- Next.js (SSR with getServerSideProps)
- TailwindCSS
- Multiple theme templates (d1, d2, d3)
- Stripe.js for payments

## 🚀 Key Features

### 1. Multi-Tenant CMS
- Each restaurant (client) has isolated data
- Dynamic menu management with categories, items, modifiers
- Location management with multiple sites per restaurant
- Theme customization (colors, logos, banners)
- Loyalty program configuration
- Promo tiles and specials scheduling

### 2. Order Processing
- **Checkout Flow**: Customer info → Pickup/Delivery → Payment
- **Server-side price verification** to prevent tampering
- **Loyalty points** calculation and redemption
- **First-time customer discounts**
- **Scheduled pickup times** based on operating hours
- **Table ordering** (QR code-based)

### 3. POS Integration
- **Square, Toast, Clover** OAuth-based authentication
- **Menu sync**: POS → DineDesk (automatic on connect + nightly + webhook-triggered)
- **Order push**: DineDesk → POS with catalog linking (posItemId → catalog_object_id)
- **Status polling**: Every 30s, poll POS for order status updates
- **Cancellation sync**: Auto-refund via Stripe when POS cancels an order
- **Webhook handlers** for real-time menu updates from POS

### 4. Real-Time Updates
- **Socket.io rooms**: `client-{clientId}` for CMS, `order:{orderId}` for customers
- Live order status updates without page refresh
- Broadcast on status changes, new orders, cancellations

### 5. Booking System
- Table availability checking with conflict detection
- Auto-assign tables based on party size
- Email/SMS confirmation methods
- Rate-limited booking creation

### 6. Payment Processing
- **Stripe Connect** (preferred) for multi-tenant payments
- **Stripe.js Elements** for secure card handling
- **Apple Pay / Google Pay** support
- **Payment confirmation** via webhook verification
- **Automatic refunds** on POS cancellations

### 7. Deployment
- **Netlify** integration for customer site deployment
- **Railway** for API hosting
- **Environment-based configuration** (dev/staging/production)

## 🔐 Security

- **Authentication**: JWT tokens for CMS access
- **Rate limiting**: On booking and menu sync endpoints
- **Encryption**: POS credentials encrypted with AES-256-GCM
- **Input validation**: Server-side price verification on orders
- **CORS**: Configured for allowed origins
- **SQL injection prevention**: Prisma ORM with parameterized queries

## 📊 Database Schema

Key models:
- `Client` — Restaurant tenant
- `Location` — Restaurant locations
- `MenuItem` — Menu items with POS linking (posItemId)
- `Order` — Orders with POS tracking (posOrderId, posStatusLastCheckedAt)
- `Booking` — Table reservations
- `Customer` — Customer profiles with loyalty points
- `Reward` — Loyalty rewards
- `POSConfig` — POS integration settings
- `PaymentGateway` — Stripe configuration

## 🔧 Environment Variables

Required for API:
```
DATABASE_URL=postgresql://...
JWT_SECRET=...
STRIPE_SECRET_KEY=...
STRIPE_PUBLISHABLE_KEY=...
POS_ENCRYPTION_KEY=... # 64-char hex
SQUARE_APP_ID=...
SQUARE_APP_SECRET=...
SQUARE_REDIRECT_URI=...
CLOVER_APP_ID=...
CLOVER_APP_SECRET=...
API_BASE_URL=... # For webhook signature verification
```

## 🛠️ Development

### Setup

```bash
# Install dependencies
npm install

# Start API
cd packages/api
npm run dev

# Start CMS
cd packages/cms
npm run dev

# Start customer site
cd packages/site-template
npm run dev
```

### Database Migrations

```bash
cd packages/api
npx prisma migrate dev
npx prisma generate
```

### Build for Production

```bash
# API
cd packages/api
npm run build

# CMS
cd packages/cms
npm run build

# Customer site
cd packages/site-template
npm run build
```

## 📝 API Endpoints

### Core Routes
- `POST /api/clients/:clientId/orders` — Create order
- `PATCH /api/clients/:clientId/orders/:orderId/status` — Update status
- `GET /api/clients/:clientId/bookings` — List bookings (CMS)
- `POST /api/clients/:clientId/bookings` — Create booking
- `GET /api/clients/:clientId/locations/:locationId/tables/available-tables` — Check availability

### POS Routes
- `POST /api/clients/:clientId/pos/sync-menu` — Manual menu sync
- `POST /api/clients/:clientId/pos/test-connection` — Test POS connection
- `POST /api/clients/:clientId/pos/webhook/square` — Square webhook
- `POST /api/clients/:clientId/pos/webhook/toast` — Toast webhook
- `POST /api/clients/:clientId/pos/webhook/clover` — Clover webhook

### Payment Routes
- `POST /api/clients/:clientId/payments/create-intent` — Create Stripe PaymentIntent
- `POST /api/clients/:clientId/payments/confirm-payment` — Confirm payment
- `POST /api/clients/:clientId/payments/refund` — Issue refund

### Public Routes
- `GET /api/clients/:id/export` — Site data export (for customer site)
- `GET /api/clients/check-first-time/:clientId` — Check first-time customer
- `GET /api/qr/:clientId/:locationId/:tableNumber` — QR table lookup

## 🎨 Themes

The customer site supports multiple themes:
- **d1** — Modern minimal
- **d2** — Bold colorful
- **d3** — Elegant dark

Themes are located in `packages/site-template/components/theme-{d1,d2,d3}/`

## 🔄 Background Workers

- **menuSyncWorker** — Runs every 60s, syncs menus at midnight
- **orderPushWorker** — Processes order push queue with retry logic
- **posOrderStatusWorker** — Polls POS every 30s for status updates
- **updateOrderStatus** — Auto-updates order statuses based on elapsed time

## 🐛 Recent Bug Fixes

1. Fixed table availability query (bookingTime undefined)
2. Added authentication to bookings list endpoint
3. Fixed socket broadcast to correct client room
4. Fixed checkout first-time check URL
5. Added cross-client validation for reward redemption
6. Fixed fragile PATCH route alias in tables.js
7. Fixed SMTP port logic (now supports 587 STARTTLS)
8. Fixed FallbackAdapter to extend BasePOSAdapter
9. Added DB indexes for posOrderId and createdAt on Order table

## 📄 License

Proprietary — All rights reserved.

## 👨‍💻 Author

Built by Het Shah — Full-stack developer specializing in React, Node.js, and POS integrations.
