export type SwipeAxis = 'undecided' | 'horizontal' | 'vertical'

export type SwipeConfig = {
  edgeMarginPx: number
  dragLockPx: number
  axisRatio: number
  distancePx: number
  flickDistancePx: number
  flickVelocityPxPerMs: number
  flickMaxDurationMs: number
  rubberBandFactor: number
  maxRubberBandPx: number
  clickSuppressMs: number
}

export const SWIPE_CONFIG: SwipeConfig = {
  edgeMarginPx: 36,
  dragLockPx: 16,
  axisRatio: 1.35,
  distancePx: 56,
  flickDistancePx: 32,
  flickVelocityPxPerMs: 0.45,
  flickMaxDurationMs: 260,
  rubberBandFactor: 0.25,
  maxRubberBandPx: 56,
  clickSuppressMs: 450,
}

export function isEdgeGesture(clientX: number, viewportWidth: number, config: SwipeConfig = SWIPE_CONFIG): boolean {
  if (clientX < config.edgeMarginPx) return true
  if (viewportWidth > config.edgeMarginPx * 2 && clientX > viewportWidth - config.edgeMarginPx) return true
  return false
}

export function classifySwipeAxis(current: SwipeAxis, dx: number, dy: number, config: SwipeConfig = SWIPE_CONFIG): SwipeAxis {
  if (current !== 'undecided') return current
  const absX = Math.abs(dx)
  const absY = Math.abs(dy)
  if (absX > config.dragLockPx && absX > absY * config.axisRatio) return 'horizontal'
  if (absY > config.dragLockPx && absY >= absX) return 'vertical'
  return 'undecided'
}

export function isBoundaryBlocked(dx: number, page: number, totalPages: number): boolean {
  if (totalPages <= 1) return true
  if (dx > 0 && page <= 0) return true
  if (dx < 0 && page >= totalPages - 1) return true
  return false
}

export function dampedDragOffset(
  dx: number,
  page: number,
  totalPages: number,
  containerWidth = 0,
  config: SwipeConfig = SWIPE_CONFIG,
): number {
  if (isBoundaryBlocked(dx, page, totalPages)) {
    const damped = dx * config.rubberBandFactor
    return Math.max(-config.maxRubberBandPx, Math.min(config.maxRubberBandPx, damped))
  }
  if (containerWidth > 0) {
    const limit = Math.max(config.distancePx * 2, Math.round(containerWidth * 0.55))
    return Math.max(-limit, Math.min(limit, dx))
  }
  return dx
}

export type SwipeInput = {
  dx: number
  dy: number
  durationMs: number
  page: number
  totalPages: number
  lockedAxis?: SwipeAxis
}

export type SwipeOutcome = {
  delta: -1 | 0 | 1
  nextPage: number
  suppressClick: boolean
}

export function resolveSwipe(input: SwipeInput, config: SwipeConfig = SWIPE_CONFIG): SwipeOutcome {
  const safeTotal = Math.max(1, input.totalPages)
  const safePage = Math.max(0, Math.min(safeTotal - 1, input.page))
  const absX = Math.abs(input.dx)
  const absY = Math.abs(input.dy)
  const horizontalDominant = absX > absY * config.axisRatio
  const enteredHorizontalDrag =
    input.lockedAxis === 'horizontal' ||
    (input.lockedAxis !== 'vertical' && absX > config.dragLockPx && horizontalDominant)

  if (input.lockedAxis === 'vertical' || safeTotal <= 1 || !horizontalDominant) {
    return { delta: 0, nextPage: safePage, suppressClick: enteredHorizontalDrag }
  }

  const byDistance = absX >= config.distancePx
  const velocity = input.durationMs > 0 ? absX / input.durationMs : 0
  const byFlick =
    absX >= config.flickDistancePx &&
    input.durationMs > 0 &&
    input.durationMs <= config.flickMaxDurationMs &&
    velocity >= config.flickVelocityPxPerMs

  if (!byDistance && !byFlick) {
    return { delta: 0, nextPage: safePage, suppressClick: enteredHorizontalDrag }
  }

  if (input.dx < 0 && safePage < safeTotal - 1) {
    return { delta: 1, nextPage: safePage + 1, suppressClick: true }
  }
  if (input.dx > 0 && safePage > 0) {
    return { delta: -1, nextPage: safePage - 1, suppressClick: true }
  }
  return { delta: 0, nextPage: safePage, suppressClick: enteredHorizontalDrag }
}

export type ClickGuard = { until: number }

export const createClickGuard = (): ClickGuard => ({ until: 0 })

export function armClickGuard(guard: ClickGuard, now: number, config: SwipeConfig = SWIPE_CONFIG): void {
  guard.until = now + config.clickSuppressMs
}

export function resetClickGuard(guard: ClickGuard): void {
  guard.until = 0
}

export function shouldSuppressClick(guard: ClickGuard, now: number): boolean {
  return guard.until > 0 && now <= guard.until
}

export function consumeSuppressedClick(guard: ClickGuard, now: number): boolean {
  if (!shouldSuppressClick(guard, now)) return false
  guard.until = 0
  return true
}
