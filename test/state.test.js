/**
 * Unit tests for the M1 pure core: education gate, version allocation,
 * preview binding, markdown meta projection, and the tracker.
 * Run: node --test test/
 */

import assert from "node:assert/strict"
import { test } from "node:test"

import {
	createSessionState,
	nextVersion,
	requireEducated,
	requirePreviewMatch,
	sessionKey,
	sha256Hex
} from "../lib/state.js"
import { createTracker } from "../lib/tracker.js"

test("education gate refuses before getStatus and accepts after", () => {
	const state = createSessionState()
	assert.throws(() => requireEducated(state, "pmr.markdown"), /pmr.getStatus/)
	state.educated = true
	requireEducated(state, "pmr.markdown")
})

test("fresh session state is uneducated with no preview", () => {
	const state = createSessionState()
	assert.equal(state.educated, false)
	assert.equal(state.preview, null)
	assert.equal(state.slots.size, 0)
})

test("nextVersion chains versions per slot with null parent on first", () => {
	const state = createSessionState()
	const v1 = nextVersion(state, "main")
	assert.deepEqual(v1, { version: 1, parentVersion: null })
	const v2 = nextVersion(state, "main")
	assert.deepEqual(v2, { version: 2, parentVersion: 1 })
	const other = nextVersion(state, "report")
	assert.deepEqual(other, { version: 1, parentVersion: null })
})

test("requirePreviewMatch refuses without preview and on mismatch", () => {
	const state = createSessionState()
	assert.throws(() => requirePreviewMatch(state, "a".repeat(64)), /no successful pmr.preview/)
	state.preview = { sha256: sha256Hex("v1"), callId: "call-1" }
	requirePreviewMatch(state, sha256Hex("v1"))
	assert.throws(() => requirePreviewMatch(state, sha256Hex("v2")), /content changed since preview/)
})

test("sha256Hex is stable and hex-encoded", () => {
	const hash = sha256Hex("hello")
	assert.match(hash, /^[0-9a-f]{64}$/)
	assert.equal(hash, sha256Hex("hello"))
	assert.notEqual(hash, sha256Hex("hellp"))
})

test("sessionKey prefers id then sessionId and rejects null", () => {
	assert.equal(sessionKey({ id: "a" }), "a")
	assert.equal(sessionKey({ sessionId: "b" }), "b")
	assert.equal(sessionKey(null), null)
	assert.equal(sessionKey({}), null)
})

const pmrCall = (callId, toolName, turn, step) => ({
	type: "tool/call",
	callId,
	name: toolName,
	turn,
	step,
	arguments: "{}"
})

const pmrResult = (callId, turn, step, meta, isError = false) => ({
	type: "tool/result",
	turn,
	step,
	message: { role: "tool", toolCallId: callId, isError },
	meta
})

test("tracker returns the latest pmr delivery of a turn", () => {
	const tracker = createTracker()
	tracker.onEvent("s1", pmrCall("c1", "pmr.markdown", 3, 2))
	tracker.onEvent("s1", pmrResult("c1", 3, 2, { pmr: { kind: "markdown", markdown: "first", bytes: 5, version: 1 } }))
	assert.deepEqual(tracker.finalFor("s1", 3).pmr.markdown, "first")
	assert.equal(tracker.finalFor("s1", 4), null)
})

test("tracker ignores non-pmr tools and non-pmr meta", () => {
	const tracker = createTracker()
	tracker.onEvent("s1", pmrCall("c1", "bash", 1, 1))
	tracker.onEvent("s1", pmrResult("c1", 1, 1, { pmr: { kind: "markdown", markdown: "x", bytes: 1 } }))
	assert.equal(tracker.finalFor("s1", 1), null)
	tracker.onEvent("s1", pmrCall("c2", "pmr.markdown", 1, 2))
	tracker.onEvent("s1", pmrResult("c2", 1, 2, { other: true }))
	assert.equal(tracker.finalFor("s1", 1), null)
})

test("tracker skips error results and keeps only the latest per turn", () => {
	const tracker = createTracker()
	tracker.onEvent("s1", pmrCall("c1", "pmr.markdown", 2, 1))
	tracker.onEvent("s1", pmrResult("c1", 2, 1, { pmr: { kind: "markdown", markdown: "failed", bytes: 6 } }, true))
	assert.equal(tracker.finalFor("s1", 2), null)
	tracker.onEvent("s1", pmrCall("c2", "pmr.markdown", 2, 3))
	tracker.onEvent("s1", pmrResult("c2", 2, 3, { pmr: { kind: "markdown", markdown: "good", bytes: 4, version: 1 } }))
	tracker.onEvent("s1", pmrCall("c3", "pmr.markdown", 2, 5))
	tracker.onEvent("s1", pmrResult("c3", 2, 5, { pmr: { kind: "markdown", markdown: "better", bytes: 6, version: 2 } }))
	assert.deepEqual(tracker.finalFor("s1", 2).pmr.markdown, "better")
})

test("tracker dispose forgets a session", () => {
	const tracker = createTracker()
	tracker.onEvent("s1", pmrCall("c1", "pmr.markdown", 1, 1))
	tracker.onEvent("s1", pmrResult("c1", 1, 1, { pmr: { kind: "markdown", markdown: "x", bytes: 1 } }))
	tracker.dispose("s1")
	assert.equal(tracker.finalFor("s1", 1), null)
})
