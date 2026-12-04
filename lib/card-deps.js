import { PRESETS } from "./cdnjs.js"

export const DEFAULT_MAX_DEPENDENCIES_PER_CARD = 5

const presetsById = new Map(PRESETS.map((asset) => [asset.id, asset]))
const presetsByUrl = new Map(PRESETS.map((asset) => [asset.url, asset]))

const escapeAttribute = (text) => text
	.replaceAll("&", "&amp;")
	.replaceAll('"', "&quot;")
	.replaceAll("<", "&lt;")
	.replaceAll(">", "&gt;")
const sameAsset = (a, b) => a.type === b.type && a.integrity === b.integrity

function dependencyTag(asset, id) {
	const url = escapeAttribute(asset.url)
	const attrs = `integrity="${escapeAttribute(asset.integrity)}" crossorigin="anonymous" data-pmr-dependency="${escapeAttribute(id)}"`
	if (asset.type === "script") return `<script src="${url}" ${attrs}></script>`
	if (asset.type === "style") return `<link rel="stylesheet" href="${url}" ${attrs}>`
	throw new Error(`unsupported managed dependency type for ${id}`)
}

function requireWithinCap(count, maxPerCard) {
	if (count > maxPerCard) {
		throw new Error(`a PMR card supports at most ${maxPerCard} managed dependencies; reduce dependencies and preview again`)
	}
}

/** Resolve a selection by value so omitted render arguments can reuse the exact previewed tags. */
export function resolveCardDependencies(refs, imports, maxPerCard) {
	if (refs === undefined) return undefined
	if (!Array.isArray(refs)) throw new Error("dependencies must be an array of PMR dependency IDs")
	const assets = new Map()
	const versions = new Map()
	const ids = []
	const tags = []
	for (const ref of refs) {
		if (typeof ref !== "string" || ref.length === 0) throw new Error("dependencies must contain non-empty PMR dependency IDs")
		const asset = presetsById.get(ref) ?? imports.get(ref)
		if (asset === undefined) throw new Error(`unknown PMR dependency ${JSON.stringify(ref)}; see pmr.getStatus for presets and session imports`)
		const version = versions.get(asset.name)
		if (version !== undefined && version !== asset.version) {
			throw new Error(`conflicting managed dependency versions for ${asset.name}: ${version} and ${asset.version}`)
		}
		const existing = assets.get(asset.url)
		if (existing !== undefined) {
			if (!sameAsset(asset, existing)) throw new Error(`conflicting managed dependency records for ${asset.url}`)
			continue
		}
		requireWithinCap(assets.size + 1, maxPerCard)
		versions.set(asset.name, asset.version)
		assets.set(asset.url, asset)
		const preset = presetsByUrl.get(asset.url)
		const id = preset !== undefined && sameAsset(asset, preset) ? preset.id : asset.id
		ids.push(id)
		tags.push(dependencyTag(asset, id))
	}
	return ids.length === 0 ? undefined : { ids, urls: [...assets.keys()], prefix: tags.join("\n") + "\n" }
}

export function withCardDependencies(content, selection, { maxPerCard, maxInlineBytes, maxFileBytes }) {
	if (selection === undefined) return content
	requireWithinCap(selection.urls.length, maxPerCard)
	const text = selection.prefix + content.text
	const bytes = Buffer.from(text, "utf8")
	if (bytes.byteLength > maxFileBytes) {
		throw new Error(`HTML with managed dependencies is ${bytes.byteLength} bytes, above the ${maxFileBytes}-byte hard limit; shorten the HTML or reduce dependencies`)
	}
	return { ...content, text, bytes, oversized: bytes.byteLength > maxInlineBytes }
}
