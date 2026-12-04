import assert from "node:assert/strict"
import { test } from "node:test"
import { registerPmrTools } from "../lib/tools.js"

test("discovery is gated and repeating a session import preserves the original pin", async t => {
	const registered = new Map(), session = { id: "discovery" }
	registerPmrTools({
		ctx: { tools: { register: (def, options) => registered.set(def.name, { def, options }) } },
		config: { cdnRecommended: [] }, resolveVision: async () => true
	})
	const call = (name, args, owner = session) => registered.get("pmr." + name).def.execute(args, { agent: { session: owner } })
	const sri = "sha512-" + Buffer.alloc(64, 7).toString("base64")
	let reads = 0
	t.mock.method(globalThis, "fetch", async () => {
		reads++
		return Response.json({ name: "demo", version: "1.0.0", files: ["demo.js"], sri: { "demo.js": sri } })
	})
	const args = { name: "demo", version: "1.0.0", file: "demo.js" }
	for (const key of ["search_cdnjs_lib", "import_cdnjs_lib"]) {
		assert.equal(typeof registered.get("pmr." + key).options.when, "function")
		await assert.rejects(call(key, args), /getStatus/)
	}
	assert.equal(reads, 0)
	await call("getStatus", {})
	const record = await call("import_cdnjs_lib", args)
	assert.equal(record.integrity, sri)
	assert.deepEqual(await call("import_cdnjs_lib", args), record)
	assert.equal(reads, 1)
	assert.deepEqual((await call("getStatus", {})).dependencies.imports, [record])
	assert.deepEqual((await call("getStatus", {}, { id: "other" })).dependencies.imports, [])
})
