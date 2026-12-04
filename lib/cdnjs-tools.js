/** cdnjs discovery is host-side metadata only; execution belongs to the card iframe. */
import { defineTool } from "@deepseek-ai/dsh-tools"
import { importCdnjs, searchCdnjs } from "./cdnjs.js"
import { GATE_POINTER } from "./guide.js"
import { requireEducated } from "./state.js"

const MAX_SESSION_IMPORTS = 64
const jsonOutput = { schema: { type: "json" }, render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }] }

export function registerCdnjsTools({ ctx, stateOf, gated }) {
	const options = { when: gated }
	ctx.tools.register(defineTool({
		name: "pmr.search_cdnjs_lib",
		description: "Search the cdnjs catalog, list versions, or find signed JS/CSS files. Reads metadata only. " + GATE_POINTER,
		parameters: {
			query: { type: "string", description: "Keyword search; omit name and version in this mode." },
			name: { type: "string", description: "Exact cdnjs library name. Without version, list its published versions." },
			version: { type: "string", description: "Exact version with name: list importable file candidates." },
			fileFilter: { type: "string", description: "Optional filename substring in file-list mode." },
			limit: { type: "number", description: "Maximum results, 1–50 (default 20)." },
			offset: { type: "number", description: "Start offset, 0–10000; version/file lists only." }
		},
		output: jsonOutput,
		isConcurrencySafe: () => true,
		async execute(args, exec) {
			requireEducated(stateOf(exec.agent?.session ?? {}), "pmr.search_cdnjs_lib")
			return searchCdnjs(args, exec.signal)
		}
	}), options)

	ctx.tools.register(defineTool({
		name: "pmr.import_cdnjs_lib",
		description: "Pin one official cdnjs browser asset with integrity metadata for this live session. Pass the returned id in preview.dependencies to load it in that card; import does not execute code. " + GATE_POINTER,
		parameters: {
			name: { type: "string", required: true, description: "Exact cdnjs library name from search (not a URL)." },
			version: { type: "string", required: true, description: "Exact release, not a version range or latest." },
			file: { type: "string", required: true, description: "Exact signed browser JS or CSS file path from the version listing." }
		},
		output: jsonOutput,
		async execute(args, exec) {
			const state = stateOf(exec.agent?.session ?? {})
			requireEducated(state, "pmr.import_cdnjs_lib")
			// Re-import returns the original pin; a published hash must not silently replace it.
			for (const entry of state.imports.values()) {
				if (entry.name === args.name && entry.version === args.version && entry.file === args.file) return entry
			}
			const record = await importCdnjs(args, exec.signal)
			if (state.imports.has(record.id)) return state.imports.get(record.id)
			if (state.imports.size >= MAX_SESSION_IMPORTS) throw new Error(`This session already has ${MAX_SESSION_IMPORTS} imported files; reuse an existing id.`)
			state.imports.set(record.id, record)
			return record
		}
	}), options)
}
