import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SWIPE_CONFIG,
  armClickGuard,
  classifySwipeAxis,
  consumeSuppressedClick,
  createClickGuard,
  dampedDragOffset,
  isBoundaryBlocked,
  isEdgeGesture,
  resetClickGuard,
  resolveSwipe,
  shouldSuppressClick,
} from '../src/swipe.ts'

test('edge gesture detection reserves both left and right viewport margins for OS back gesture', () => {
  assert.equal(isEdgeGesture(0, 1536), true)
  assert.equal(isEdgeGesture(35, 1536), true)
  assert.equal(isEdgeGesture(36, 1536), false)
  assert.equal(isEdgeGesture(768, 1536), false)
  assert.equal(isEdgeGesture(1500, 1536), false)
  assert.equal(isEdgeGesture(1501, 1536), true)
  assert.equal(isEdgeGesture(1536, 1536), true)
})

test('axis classification locks horizontal only when horizontal clearly dominates vertical', () => {
  assert.equal(classifySwipeAxis('undecided', 12, 0), 'undecided')
  assert.equal(classifySwipeAxis('undecided', -16, 0), 'undecided')
  assert.equal(classifySwipeAxis('undecided', -17, 0), 'horizontal')
  assert.equal(classifySwipeAxis('undecided', 20, 14), 'horizontal')
  assert.equal(classifySwipeAxis('undecided', 20, 15), 'undecided')
  assert.equal(classifySwipeAxis('undecided', 5, 18), 'vertical')
  assert.equal(classifySwipeAxis('horizontal', 0, 100), 'horizontal')
  assert.equal(classifySwipeAxis('vertical', 100, 0), 'vertical')
})

test('swipe resolution handles next/prev page turns, fast flicks, boundaries and single page', () => {
  // Left swipe -> next page
  assert.deepEqual(
    resolveSwipe({ dx: -80, dy: 10, durationMs: 220, page: 0, totalPages: 2, lockedAxis: 'horizontal' }),
    { delta: 1, nextPage: 1, suppressClick: true },
  )
  // Right swipe -> prev page
  assert.deepEqual(
    resolveSwipe({ dx: 80, dy: -8, durationMs: 220, page: 1, totalPages: 2, lockedAxis: 'horizontal' }),
    { delta: -1, nextPage: 0, suppressClick: true },
  )
  // Fast flick above flick threshold (40px in 60ms = 0.67 px/ms) flips page
  assert.deepEqual(
    resolveSwipe({ dx: -40, dy: 4, durationMs: 60, page: 0, totalPages: 2, lockedAxis: 'horizontal' }),
    { delta: 1, nextPage: 1, suppressClick: true },
  )
  // Boundary: page 0 swipe right does not underflow, still suppresses accidental click
  assert.deepEqual(
    resolveSwipe({ dx: 120, dy: 0, durationMs: 180, page: 0, totalPages: 2, lockedAxis: 'horizontal' }),
    { delta: 0, nextPage: 0, suppressClick: true },
  )
  // Boundary: last page swipe left does not overflow, still suppresses accidental click
  assert.deepEqual(
    resolveSwipe({ dx: -120, dy: 0, durationMs: 180, page: 1, totalPages: 2, lockedAxis: 'horizontal' }),
    { delta: 0, nextPage: 1, suppressClick: true },
  )
  // Single page gracefully stays at page 0 without error
  assert.deepEqual(
    resolveSwipe({ dx: -120, dy: 0, durationMs: 180, page: 0, totalPages: 1, lockedAxis: 'horizontal' }),
    { delta: 0, nextPage: 0, suppressClick: true },
  )
})

test('diagonal, vertical, and short drags never misfire page changes and preserve normal taps', () => {
  // Minor finger jitter during tap -> no page change, click allowed
  assert.deepEqual(
    resolveSwipe({ dx: -8, dy: 6, durationMs: 90, page: 0, totalPages: 2, lockedAxis: 'undecided' }),
    { delta: 0, nextPage: 0, suppressClick: false },
  )
  // Short slow drag past dragLockPx -> no page change, but click is suppressed
  assert.deepEqual(
    resolveSwipe({ dx: -30, dy: 0, durationMs: 320, page: 0, totalPages: 2, lockedAxis: 'horizontal' }),
    { delta: 0, nextPage: 0, suppressClick: true },
  )
  // Diagonal drag (|dx| <= |dy| * 1.35) -> no page change
  assert.deepEqual(
    resolveSwipe({ dx: -90, dy: 80, durationMs: 180, page: 0, totalPages: 2, lockedAxis: 'undecided' }),
    { delta: 0, nextPage: 0, suppressClick: false },
  )
  // Vertical locked drag -> no page change, click not hijacked by horizontal swipe guard
  assert.deepEqual(
    resolveSwipe({ dx: -80, dy: 20, durationMs: 150, page: 0, totalPages: 2, lockedAxis: 'vertical' }),
    { delta: 0, nextPage: 0, suppressClick: false },
  )
  // Dragged horizontally past lock then returned near 0 -> no page change, click still suppressed
  assert.deepEqual(
    resolveSwipe({ dx: -4, dy: 0, durationMs: 250, page: 0, totalPages: 2, lockedAxis: 'horizontal' }),
    { delta: 0, nextPage: 0, suppressClick: true },
  )
})

test('rubber-band damping attenuates boundary and single-page drags and caps max offset', () => {
  assert.equal(isBoundaryBlocked(100, 0, 2), true)
  assert.equal(isBoundaryBlocked(-100, 0, 2), false)
  assert.equal(isBoundaryBlocked(-100, 1, 2), true)
  assert.equal(isBoundaryBlocked(100, 1, 2), false)
  assert.equal(isBoundaryBlocked(-100, 0, 1), true)
  assert.equal(isBoundaryBlocked(100, 0, 1), true)

  // 0.25x attenuation at boundary
  assert.equal(dampedDragOffset(80, 0, 2, 900), 20)
  // Capped at maxRubberBandPx (56px)
  assert.equal(dampedDragOffset(400, 0, 2, 900), SWIPE_CONFIG.maxRubberBandPx)
  assert.equal(dampedDragOffset(-400, 1, 2, 900), -SWIPE_CONFIG.maxRubberBandPx)
  assert.equal(dampedDragOffset(-400, 0, 1, 900), -SWIPE_CONFIG.maxRubberBandPx)
  // Valid swipe direction follows finger 1:1 up to 55% of container width
  assert.equal(dampedDragOffset(-120, 0, 2, 900), -120)
  assert.equal(dampedDragOffset(-800, 0, 2, 900), -495)
})

test('click guard suppresses trailing click once and resets cleanly on new touch or expiry', () => {
  const guard = createClickGuard()
  assert.equal(shouldSuppressClick(guard, 1000), false)
  armClickGuard(guard, 1000)
  assert.equal(shouldSuppressClick(guard, 1100), true)
  assert.equal(consumeSuppressedClick(guard, 1100), true)
  // Already consumed -> next click is allowed
  assert.equal(consumeSuppressedClick(guard, 1120), false)
  // Expires after clickSuppressMs
  armClickGuard(guard, 2000)
  assert.equal(shouldSuppressClick(guard, 2000 + SWIPE_CONFIG.clickSuppressMs + 1), false)
  // Explicit reset on next pointerdown allows immediate tap
  armClickGuard(guard, 3000)
  resetClickGuard(guard)
  assert.equal(shouldSuppressClick(guard, 3010), false)
})
