package chat

import "time"

// SetNativeHistoryLoadAttemptLimit shortens the per-attempt provider load bound
// for tests and returns a restore function.
func SetNativeHistoryLoadAttemptLimit(limit time.Duration) (restore func()) {
	previous := nativeHistoryLoadAttemptLimit
	nativeHistoryLoadAttemptLimit = limit
	return func() { nativeHistoryLoadAttemptLimit = previous }
}

// SetRenderMeasureTimeout shortens how long publishing waits for heights, for
// tests, and returns a restore function.
func SetRenderMeasureTimeout(timeout time.Duration) (restore func()) {
	previous := renderMeasureTimeout
	renderMeasureTimeout = timeout
	return func() { renderMeasureTimeout = previous }
}

// WaitRenderMeasures waits for the background measures PublishRender started.
func (s *Service) WaitRenderMeasures() { s.renderMeasures.Wait() }

// SetDeltaFlushInterval changes how long streamed deltas may wait to be batched
// for controllers started afterwards, and returns a restore function. Zero writes
// every delta on its own, the way the projector worked before batching.
func SetDeltaFlushInterval(interval time.Duration) (restore func()) {
	previous := deltaFlushInterval
	deltaFlushInterval = interval
	return func() { deltaFlushInterval = previous }
}

// DeltaRunMaxBytes is the most delta text one batched write carries.
const DeltaRunMaxBytes = deltaRunMaxBytes

// SetHibernateFinishTimeout shortens how long hibernating waits for the
// provider to confirm it stopped, for tests, and returns a restore function.
func SetHibernateFinishTimeout(timeout time.Duration) (restore func()) {
	previous := hibernateFinishTimeout
	hibernateFinishTimeout = timeout
	return func() { hibernateFinishTimeout = previous }
}

// SetTurnAckWait shortens how long Interrupt waits for the provider to
// acknowledge a freshly handed turn, for tests, and returns a restore function.
func SetTurnAckWait(wait time.Duration) (restore func()) {
	previous := turnAckWait
	turnAckWait = wait
	return func() { turnAckWait = previous }
}

// WrapSideStore lets a test wrap the side chat store of a service before any
// side chat is recovered or opened.
func (s *Service) WrapSideStore(wrap func(SideStore) SideStore) {
	s.sides.mu.Lock()
	defer s.sides.mu.Unlock()
	s.sides.store = wrap(s.sides.store)
}
