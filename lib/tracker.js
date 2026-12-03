/**
 * PMR delivery fold: a pure transition over session events.
 *
 * Two delivery paths exist, and both are durable:
 * - Native mode: the model calls pmr.* directly; identity arrives as a
 *   tool/call event (name + callId) and the meta rides the paired
 *   tool/result event.
 * - PTC mode: the model wraps pmr.* as SDK bindings inside run_code; the
 *   binding's call is never a tool/call, and its meta rides the
 *   tool/ptc-dispatch settlement event keyed by subCallId. That event has no
 *   turn of its own, so the root run_code callId -> turn mapping from
 *   tool/call provides it.
 *
 * The fold is consumed twice: the session-projection unit (durable across
 * host restarts; the framework replays committed events and checkpoints the
 * state) and the createTracker wrapper (per-session in-memory view used by
 * tests). Events arrive either flattened or in the persisted/live envelope
 * {type, seq, time, data}; both are accepted unchanged.
 * @module dsh-pmr/tracker
 */

/** Cap on remembered pmr.* deliveries per session (state must stay bounded). */
export const RESULT_LIMIT = 64
/** Cap on remembered tool/call identities used to resolve PTC root turns. */
export const CALL_LIMIT = 512

/** Delivery kinds that render as a turn's final answer card (excludes pmr.preview). */
const FINAL_DELIVERY_KINDS = new Set(["markdown", "render"])

const isFinalDeliveryMeta = (value) =>
	value !== null &&
	typeof value === "object" &&
	typeof value.pmr === "object" &&
	value.pmr !== null &&
	FINAL_DELIVERY_KINDS.has(value.pmr.kind)

/** Fresh fold state (plain JSON: the persisted-checkpoint precondition). */
export function initPmrState() {
	return { calls: {}, results: [] }
}

/** Drop the oldest inserted key of a bounded calls record. */
function withoutOldest(calls) {
	const next = { ...calls }
	delete next[Object.keys(next)[0]]
	return next
}

/**
 * Pure transition: previous state + one session event -> next state. Returns
 * the SAME reference when the event does not change the pmr view (Object.is
 * gates the projection drive downstream).
 * @param {object} state - fold state from initPmrState.
 * @param {object} event - flattened or envelope-wrapped session event.
 * @returns {object} next state.
 */
export function applyPmrEvent(state, event) {
	if (event === null || typeof event !== "object") return state
	const payload =
		event.data !== null && event.data !== undefined && typeof event.data === "object" ? event.data : event

	if (event.type === "tool/call") {
		if (typeof payload.name !== "string" || payload.callId === undefined) return state
		const calls =
			Object.keys(state.calls).length >= CALL_LIMIT ? withoutOldest(state.calls) : { ...state.calls }
		calls[String(payload.callId)] = { name: payload.name, turn: payload.turn, step: payload.step }
		return { calls, results: state.results }
	}

	if (event.type === "tool/result") {
		const callId = payload.message?.toolCallId
		const call = callId !== undefined ? state.calls[String(callId)] : undefined
		if (call === undefined || !call.name.startsWith("pmr.")) return state
		if (payload.message?.isError === true || !isFinalDeliveryMeta(payload.meta)) return state
		const turn = typeof payload.turn === "number" ? payload.turn : call.turn
		if (typeof turn !== "number") return state
		const results =
			state.results.length >= RESULT_LIMIT ? state.results.slice(-(RESULT_LIMIT - 1)) : state.results.slice()
		results.push({ turn, step: payload.step ?? call.step, callId: String(callId), tool: call.name, pmr: payload.meta.pmr })
		return { calls: state.calls, results }
	}

	if (event.type === "tool/ptc-dispatch") {
		if (typeof payload.name !== "string" || !payload.name.startsWith("pmr.")) return state
		if (payload.isError === true || !isFinalDeliveryMeta(payload.meta)) return state
		const root = state.calls[String(payload.rootCallId)] ?? state.calls[String(payload.parentCallId)]
		const turn = root?.turn
		if (typeof turn !== "number") return state
		const results =
			state.results.length >= RESULT_LIMIT ? state.results.slice(-(RESULT_LIMIT - 1)) : state.results.slice()
		results.push({ turn, step: root?.step, callId: String(payload.subCallId), tool: payload.name, pmr: payload.meta.pmr })
		return { calls: state.calls, results }
	}

	return state
}

/**
 * Latest PMR final delivery of one turn (ignores non-delivery records such as
 * legacy checkpointed previews).
 * @param {object} state - fold state.
 * @param {number|string} turn - turn number.
 * @returns {object|null} tracked delivery or null.
 */
export function latestForTurn(state, turn) {
	const wanted = Number(turn)
	for (let index = state.results.length - 1; index >= 0; index -= 1) {
		const entry = state.results[index]
		if (Number(entry.turn) === wanted && FINAL_DELIVERY_KINDS.has(entry.pmr?.kind)) return entry
	}
	return null
}

/**
 * Per-session in-memory tracker wrapper over the pure fold (tests and any
 * live-only consumer; the durable path is the session projection).
 * @returns {object} tracker with onEvent/dispose/finalFor.
 */
export function createTracker() {
	const sessions = new Map()
	const bucket = (sessionId) => {
		let state = sessions.get(sessionId)
		if (state === undefined) {
			state = initPmrState()
			sessions.set(sessionId, state)
		}
		return state
	}
	return {
		onEvent(sessionId, event) {
			if (typeof sessionId !== "string") return
			const state = bucket(sessionId)
			sessions.set(sessionId, applyPmrEvent(state, event))
		},
		dispose(sessionId) {
			sessions.delete(sessionId)
		},
		finalFor(sessionId, turn) {
			const state = sessions.get(sessionId)
			return state === undefined ? null : latestForTurn(state, turn)
		}
	}
}
