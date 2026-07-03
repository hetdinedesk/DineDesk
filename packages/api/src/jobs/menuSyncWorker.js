/**
 * Menu Sync Worker — nightly midnight cron
 * Runs once per minute to check if midnight has passed, then syncs
 * all clients that have autoSyncEnabled=true and a connected POS.
 */
const { prisma } = require('../lib/prisma')

let lastMidnightDate = null // tracks the calendar date of the last midnight run

function getTodayDateString() {
  return new Date().toLocaleDateString('en-CA') // YYYY-MM-DD in local server time
}

function isMidnightWindow() {
  const now = new Date()
  const hours = now.getHours()
  const minutes = now.getMinutes()
  // Fire in the 12:00am – 12:01am window
  return hours === 0 && minutes === 0
}

async function runNightlyMenuSync() {
  const today = getTodayDateString()

  if (!isMidnightWindow()) return
  if (lastMidnightDate === today) return // already ran tonight

  lastMidnightDate = today
  console.log(`[MenuSyncWorker] Midnight sync starting for ${today}`)

  let synced = 0
  let failed = 0

  try {
    const configs = await prisma.pOSConfig.findMany({
      where: {
        connected: true,
        autoSyncEnabled: true,
        posType: { not: 'none' }
      },
      select: { clientId: true, posType: true }
    })

    console.log(`[MenuSyncWorker] Found ${configs.length} client(s) to sync`)

    // Import here to avoid circular dependency at module load time
    const { performMenuSync } = require('../routes/pos')

    for (const config of configs) {
      try {
        const result = await performMenuSync(config.clientId, 'scheduled')
        console.log(
          `[MenuSyncWorker] ✅ ${config.clientId} (${config.posType}): ` +
          `+${result.itemsAdded} new, ~${result.itemsUpdated} updated, -${result.itemsRemoved} removed`
        )
        synced++
      } catch (err) {
        console.error(`[MenuSyncWorker] ❌ ${config.clientId} (${config.posType}): ${err.message}`)

        // Log the failure to MenuSyncLog
        try {
          const pos = await prisma.pOSConfig.findUnique({ where: { clientId: config.clientId } })
          if (pos) {
            await prisma.menuSyncLog.create({
              data: {
                clientId: config.clientId,
                posConfigId: pos.id,
                syncType: 'scheduled',
                status: 'failed',
                errorMessage: err.message
              }
            })
          }
        } catch (_) {}

        failed++
      }
    }

    console.log(`[MenuSyncWorker] Nightly sync complete: ${synced} succeeded, ${failed} failed`)
  } catch (err) {
    console.error('[MenuSyncWorker] Fatal error during nightly sync:', err.message)
  }
}

module.exports = { runNightlyMenuSync }
