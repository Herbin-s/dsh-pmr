/**
 * PTC-mode tracker tests: pmr.* bindings wrapped in run_code deliver their
 * meta on tool/ptc-dispatch events keyed by subCallId, with the turn coming
 * from the enclosing run_code tool/call.
 */

import assert from "node:assert/strict"
import { test } from "node:test"

import { createTracker } from "../lib/tracker.js"

const rootCall = (callId, turn, step) => ({
	type: "tool/call",
	callId,
	name: "run_code",
	turn,
	step,
	arguments: "{}"
})

const ptcDispatch = (rootId, subId, name, meta, isError = false) => ({
	type: "tool/ptc-dispatch",
	rootCallId: rootId,
	parentCallId: rootId,
	subCallId: subId,
	name,
	arguments: {},
	isError,
	content: [{ type: "text", text: "..." }],
	meta
})

test("ptc dispatch records a pmr delivery with the root turn", () => {
	const tracker = createTracker()
	tracker.onEvent("s1", rootCall("call-root-1", 2, 4))
	tracker.onEvent(
		"s1",
		ptcDispatch("call-root-1", "call-root-1:ptc:1", "pmr.markdown", {
			pmr: { kind: "markdown", markdown: "hi", bytes: 2, version: 1 }
		})
	)
	const found = tracker.finalFor("s1", 2)
	assert.notEqual(found, null)
	assert.equal(found.pmr.markdown, "hi")
	assert.equal(found.tool, "pmr.markdown")
	assert.equal(tracker.finalFor("s1", 3), null)
})

test("ptc dispatch without a known root turn is ignored", () => {
	const tracker = createTracker()
	tracker.onEvent(
		"s1",
		ptcDispatch("call-unknown", "call-unknown:ptc:1", "pmr.markdown", {
			pmr: { kind: "markdown", markdown: "x", bytes: 1 }
		})
	)
	assert.equal(tracker.finalFor("s1", 1), null)
})

test("ptc dispatch errors and non-pmr names are ignored", () => {
	const tracker = createTracker()
	tracker.onEvent("s1", rootCall("r1", 1, 1))
	tracker.onEvent("s1", ptcDispatch("r1", "r1:ptc:1", "pmr.markdown", { pmr: { kind: "markdown", markdown: "x", bytes: 1 } }, true))
	tracker.onEvent("s1", ptcDispatch("r1", "r1:ptc:2", "bash", { pmr: { kind: "markdown", markdown: "x", bytes: 1 } }))
	assert.equal(tracker.finalFor("s1", 1), null)
})

test("live event envelope {type, seq, time, data} is unwrapped", () => {
	const tracker = createTracker()
	tracker.onEvent("s1", { type: "tool/call", seq: 21, time: 1, data: { turn: 1, step: 1, callId: "r1", name: "run_code", arguments: "{}" } })
	tracker.onEvent("s1", {
		type: "tool/ptc-dispatch",
		seq: 23,
		time: 2,
		data: {
			rootCallId: "r1",
			parentCallId: "r1",
			subCallId: "r1:ptc:1",
			name: "pmr.markdown",
			arguments: { markdown: "x" },
			isError: false,
			content: [],
			meta: { pmr: { kind: "markdown", markdown: "envelope", bytes: 1 } }
		}
	})
	const found = tracker.finalFor("s1", 1)
	assert.notEqual(found, null)
	assert.equal(found.pmr.markdown, "envelope")
})

test("native and ptc deliveries can coexist; latest per turn wins", () => {
	const tracker = createTracker()
	tracker.onEvent("s1", { type: "tool/call", callId: "n1", name: "pmr.markdown", turn: 5, step: 1, arguments: "{}" })
	tracker.onEvent("s1", {
		type: "tool/result",
		turn: 5,
		step: 1,
		message: { role: "tool", toolCallId: "n1" },
		meta: { pmr: { kind: "markdown", markdown: "native", bytes: 6 } }
	})
	tracker.onEvent("s1", rootCall("r1", 5, 3))
	tracker.onEvent("s1", ptcDispatch("r1", "r1:ptc:1", "pmr.markdown", { pmr: { kind: "markdown", markdown: "ptc", bytes: 3 } }))
	assert.equal(tracker.finalFor("s1", 5).pmr.markdown, "ptc")
})
