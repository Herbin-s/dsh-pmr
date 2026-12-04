/**
 * Per-session PMR state and pure helpers.
 *
 * Session identity uses the object identity of the live Agent session
 * (WeakMap): every new or resumed session starts uneducated with empty
 * chains, and state disappears with the session object. The tracker in
 * tracker.js is keyed by session id string because the client route asks by
 * id after events have already arrived.
 * @module dsh-pmr/state
 */

import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { resolveDraftFile } from "./drafts.js"

/** Factory for one session's mutable state. */
export function createSessionState() {
	return {
		/** Education gate: flipped by pmr.getStatus, read by every other tool. */
		educated: false,
		/** Most recent verified preview: { sha256, callId, selection? } | null. */
		preview: null,
		/** Imported dependency ID -> pinned cdnjs asset, scoped to this live session. */
		imports: new Map(),
		/** slot -> latest committed version number (0 = none yet). */
		slots: new Map()
	}
}

/**
 * Require education for a tool other than pmr.getStatus.
 * @param {object} state - session state from {@link createSessionState}.
 * @param {string} tool - calling tool name, used in the corrective message.
 * @returns {void} nothing on success.
 * @throws {Error} corrective redirect when the session is uneducated.
 */
export function requireEducated(state, tool) {
	if (!state.educated) {
		throw new Error(
			`${tool} refused: this session has not read the PMR protocol yet. Call pmr.getStatus() first (no arguments), then retry.`
		)
	}
}

/**
 * sha256 over raw bytes, hex-encoded. One hash definition for preview
 * binding and version identity.
 * @param {Uint8Array|string} content - bytes (or utf8 string) to hash.
 * @returns {string} hex digest.
 */
export function sha256Hex(content) {
	return createHash("sha256").update(content).digest("hex")
}

/**
 * Normalize the content input shared by preview/render: exactly one of
 * path/html. Two caps apply: content above maxInlineBytes is marked
 * oversized (render snapshots it through the spill store when possible),
 * and content above maxFileBytes is refused outright.
 */
export async function readContent({ path, html }, draftDir, { maxInlineBytes, maxFileBytes }) {
	if (typeof path === "string" && typeof html === "string") {
		throw new Error("pass exactly one of path or html, not both")
	}
	if (typeof path === "string") {
		if (path.length === 0) throw new Error("path must be a non-empty string")
		const absolute = resolveDraftFile(draftDir, path)
		const bytes = await readFile(absolute)
		if (bytes.byteLength > maxFileBytes) {
			throw new Error(
				`file is ${bytes.byteLength} bytes, above the ${maxFileBytes}-byte hard limit for render sources; split the artifact or trim resources`
			)
		}
		return { bytes, text: bytes.toString("utf8"), source: { kind: "file", path }, oversized: bytes.byteLength > maxInlineBytes }
	}
	if (typeof html === "string") {
		if (Buffer.byteLength(html, "utf8") > maxFileBytes) {
			throw new Error(
				`inline html is ${Buffer.byteLength(html, "utf8")} bytes, above the ${maxFileBytes}-byte hard limit; write it to a working file and pass path instead`
			)
		}
		return {
			bytes: Buffer.from(html, "utf8"),
			text: html,
			source: { kind: "inline" },
			oversized: Buffer.byteLength(html, "utf8") > maxInlineBytes
		}
	}
	throw new Error("pass path (working file, preferred) or html (inline)")
}

/**
 * Allocate the next version for a slot.
 * @param {object} state - session state; mutates state.slots.
 * @param {string} slot - slot name.
 * @returns {{version: number, parentVersion: number|null}} new version and its parent.
 */
export function nextVersion(state, slot) {
	const parent = state.slots.get(slot) ?? 0
	const version = parent + 1
	state.slots.set(slot, version)
	return { version, parentVersion: parent === 0 ? null : parent }
}

/**
 * Verify render content against the session's registered preview.
 * @param {object} state - session state.
 * @param {string} sha256 - hash of the content being rendered.
 * @param {string} dependencyPrefix - managed tags prepended before author HTML.
 * @throws {Error} when no preview exists or the content changed since preview.
 */
export function requirePreviewMatch(state, sha256, dependencyPrefix = "") {
	if (state.preview === null) {
		throw new Error(
			"pmr.render refused: no successful pmr.preview in this session yet. Preview the exact content first, then render."
		)
	}
	if (state.preview.sha256 !== sha256) {
		throw new Error(
			"pmr.render refused: content changed since preview (sha256 mismatch). Preview the current content again, then render."
		)
	}
	// Identical HTML bytes must not substitute manually authored tags for verified managed ones, or vice versa.
	if ((state.preview.selection?.prefix ?? "") !== dependencyPrefix) {
		throw new Error("pmr.render refused: managed dependencies changed since preview. Preview the current selection again, then render.")
	}
}

/** Extract a session id from a session/event session argument (nps-compatible). */
export function sessionKey(session) {
	if (session !== null && typeof session === "object") {
		if (typeof session.id === "string") return session.id
		if (typeof session.sessionId === "string") return session.sessionId
	}
	return null
}

/** Session working directory, mirroring herbin-memory's header fallback. */
export function sessionCwd(agent) {
	const header = agent?.session?.header
	return typeof header?.cwd === "string" && header.cwd.length > 0 ? header.cwd : process.cwd()
}
