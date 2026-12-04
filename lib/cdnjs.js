import { createHash } from "node:crypto"

const API_ROOT = "https://api.cdnjs.com/libraries"
const ASSET_ROOT = "https://cdnjs.cloudflare.com/ajax/libs"
const TIMEOUT_MS = 8_000
const MAX_METADATA_BYTES = 1_048_576
const MAX_RESULTS = 50
const NAME = /^[a-zA-Z0-9](?:[a-zA-Z0-9._-]{0,78}[a-zA-Z0-9])?$/u
const VERSION = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/u
const FILE_SEGMENT = /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$/u
const MODULE_PATH = /(?:^|[./_-])(?:bundler|cjs|commonjs|esm|modules?|mjs)(?:$|[./_-])|(?:^|\/)(?:es[0-9]*|node)\/|\.(?:es[0-9]*|node)\./iu
const SRI_LENGTH = new Map([["sha256", 32], ["sha384", 48], ["sha512", 64]])

export const PRESETS = Object.freeze([
	Object.freeze(assetRecord("echarts", "5.6.0", "echarts.min.js", "script",
		"sha512-XSmbX3mhrD2ix5fXPTRQb2FwK22sRMVQTpBP2ac8hX7Dh/605hA2QDegVWiAvZPiXIxOV0CbkmUjGionDpbCmw==", "echarts")),
	Object.freeze(assetRecord("mermaid", "11.12.0", "mermaid.min.js", "script",
		"sha512-5TKaYvhenABhlGIKSxAWLFJBZCSQw7HTV7aL1dJcBokM/+3PNtfgJFlv8E6Us/B1VMlQ4u8sPzjudL9TEQ06ww==", "mermaid"))
])

/**
 * Search cdnjs by keyword, list exact versions by name, or page through signed
 * CSS/classic JS candidates by exact name and version. Descriptions are untrusted.
 */
export async function searchCdnjs({ query, name, version, limit = 20, offset = 0, fileFilter } = {}, signal) {
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RESULTS) throw new Error("cdnjs limit must be an integer from 1 to 50")
	if (!Number.isInteger(offset) || offset < 0 || offset > 10_000) throw new Error("cdnjs offset must be an integer from 0 to 10000")
	if (query !== undefined) {
		if (name !== undefined || version !== undefined || fileFilter !== undefined || offset !== 0) {
			throw new Error("cdnjs keyword search cannot be combined with name, version, fileFilter, or a nonzero offset")
		}
		return searchLibraries(query, limit, requestSignal(signal))
	}

	if (!isName(name)) throw new Error("Provide a cdnjs search query or an exact canonical library name")
	if (version === undefined) {
		if (fileFilter !== undefined) throw new Error("cdnjs fileFilter requires an exact version")
		const payload = await readMetadata(libraryApi(name, undefined, "name,versions"), requestSignal(signal))
		if (payload?.name !== name || !Array.isArray(payload.versions)) throw invalidMetadata()
		return { kind: "versions", name, ...pageResults("versions", [...new Set(payload.versions.filter(isVersion))], offset, limit) }
	}

	if (!isVersion(version)) throw new Error("Provide an exact cdnjs version (for example, 1.2.3), not a range or tag")
	if (fileFilter !== undefined && (typeof fileFilter !== "string" || fileFilter.length > 120 || !/^[a-zA-Z0-9_./-]+$/u.test(fileFilter))) {
		throw new Error("cdnjs fileFilter must be a nonempty path substring of at most 120 characters")
	}
	const release = await readRelease(name, version, requestSignal(signal))
	const filter = fileFilter?.toLowerCase()
	const files = []
	for (const file of new Set(release.files)) {
		const type = assetType(file)
		if (!type || (filter && !file.toLowerCase().includes(filter)) || !signedIntegrity(release, file)) continue
		files.push({ file, type })
	}
	return { kind: "files", name, version, ...pageResults("files", files, offset, limit) }
}

/** Resolve an exact asset from official metadata; only the sandbox loads it. */
export async function importCdnjs({ name, version, file } = {}, signal) {
	if (!isName(name)) throw new Error("Provide an exact canonical cdnjs library name")
	if (!isVersion(version)) throw new Error("Provide an exact cdnjs version (for example, 1.2.3), not a range or tag")
	const type = assetType(file)
	if (!type) throw new Error("Provide a safe relative cdnjs file path to a classic .js or .css asset")

	const release = await readRelease(name, version, requestSignal(signal))
	if (!release.files.includes(file)) throw new Error("The exact file path is not listed for this cdnjs release")
	const integrity = signedIntegrity(release, file)
	if (!integrity) throw new Error("This cdnjs file has no valid official SRI digest")

	return Object.freeze(assetRecord(name, version, file, type, integrity))
}

function isName(value) {
	return typeof value === "string" && NAME.test(value)
}

function isVersion(value) {
	return typeof value === "string" && value.length <= 80 && VERSION.test(value)
}

function assetType(file) {
	if (typeof file !== "string" || file.length > 384 || !file.split("/").every(part => FILE_SEGMENT.test(part))) return null
	if (file.endsWith(".css")) return "style"
	if (file.endsWith(".js") && !MODULE_PATH.test(file)) return "script"
	return null
}

function assetRecord(name, version, file, type, integrity, id) {
	const path = [name, version, ...file.split("/")].map(encodeURIComponent).join("/")
	const url = `${ASSET_ROOT}/${path}`
	return { id: id ?? `cdnjs:${createHash("sha256").update(url).digest("hex")}`, name, version, file, type, url, integrity }
}

function signedIntegrity({ sri }, file) {
	if (!Object.hasOwn(sri, file)) return null
	const value = sri[file]
	if (typeof value !== "string" || value.length > 95) return null
	const match = /^(sha(?:256|384|512))-([a-zA-Z0-9+/]+={0,2})$/u.exec(value)
	if (!match) return null
	const bytes = Buffer.from(match[2], "base64")
	return bytes.length === SRI_LENGTH.get(match[1]) && bytes.toString("base64") === match[2] ? value : null
}

function pageResults(key, rows, offset, limit) {
	const end = offset + limit
	return { [key]: rows.slice(offset, end), offset, total: rows.length, nextOffset: end < rows.length && end <= 10_000 ? end : null }
}

async function searchLibraries(query, limit, signal) {
	if (typeof query !== "string" || query.length > 120 || !/^[\p{L}\p{N}\p{M} ._+-]+$/u.test(query) || !query.trim()) {
		throw new Error("Provide a cdnjs keyword query of 1 to 120 characters")
	}
	const term = query.trim()
	const url = new URL(API_ROOT)
	url.search = new URLSearchParams({ search: term, fields: "name,version,description", limit: String(MAX_RESULTS) })
	const payload = await readMetadata(url, signal)
	if (!Array.isArray(payload?.results)) throw invalidMetadata()
	const hits = new Map()
	for (const result of payload.results.slice(0, MAX_RESULTS)) {
		if (!isName(result?.name) || !isVersion(result.version) || hits.has(result.name)) continue
		const description = typeof result.description === "string"
			? result.description.slice(0, 240).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ").trim()
			: ""
		hits.set(result.name, { name: result.name, version: result.version, description })
	}
	const foldedTerm = term.toLowerCase()
	const rank = ({ name }) => name === term ? 2 : name.toLowerCase() === foldedTerm ? 1 : 0
	const rows = [...hits.values()].sort((a, b) => rank(b) - rank(a))
	return { kind: "libraries", libraries: rows.slice(0, limit), offset: 0, total: rows.length, nextOffset: null }
}

function libraryApi(name, version, fields) {
	const path = version === undefined ? name : `${name}/${encodeURIComponent(version)}`
	const url = new URL(`${API_ROOT}/${path}`)
	url.searchParams.set("fields", fields)
	return url
}

async function readRelease(name, version, signal) {
	const release = await readMetadata(libraryApi(name, version, "name,version,files,sri"), signal)
	if (release?.name !== name || release.version !== version || !Array.isArray(release.files) ||
		release.sri === null || typeof release.sri !== "object" || Array.isArray(release.sri)) {
		throw invalidMetadata()
	}
	return release
}

function invalidMetadata() {
	return new Error("cdnjs returned invalid metadata or did not confirm the exact requested release")
}

function requestSignal(signal) {
	const deadline = AbortSignal.timeout(TIMEOUT_MS)
	return signal ? AbortSignal.any([signal, deadline]) : deadline
}

async function readMetadata(url, signal) {
	const bytes = await fetchMetadata(url, signal)
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
	} catch {
		throw invalidMetadata()
	}
}

async function fetchMetadata(url, signal) {
	signal.throwIfAborted()
	let response
	try {
		response = await fetch(url, { signal, redirect: "error", credentials: "omit", headers: { Accept: "application/json" } })
	} catch {
		signal.throwIfAborted()
		throw new Error("Could not reach cdnjs. Retry when the official service is available.")
	}
	const mimeType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase()
	const size = Number(response.headers.get("content-length"))
	const body = response.body
	if (!response.ok || !body || mimeType !== "application/json" || size > MAX_METADATA_BYTES) {
		void body?.cancel().catch(() => {})
		if (!response.ok) throw new Error(`cdnjs request failed (HTTP ${response.status})`)
		if (size > MAX_METADATA_BYTES) throw new Error("cdnjs response exceeds the byte limit")
		throw new Error("cdnjs returned an unexpected content type or empty response")
	}
	const reader = body.getReader()
	let finished = false
	let length = 0
	const chunks = []
	try {
		while (true) {
			signal.throwIfAborted()
			const { value, done } = await reader.read()
			signal.throwIfAborted()
			if (done) {
				finished = true
				return Buffer.concat(chunks, length)
			}
			length += value.byteLength
			if (length > MAX_METADATA_BYTES) throw new Error("cdnjs response exceeds the byte limit")
			chunks.push(value)
		}
	} finally {
		if (!finished) void reader.cancel().catch(() => {})
		reader.releaseLock()
	}
}
