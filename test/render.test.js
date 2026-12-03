/**
 * pmr.render unit tests: education gate, preview hash binding, version
 * chain, meta projection purity, and vision-gated registration.
 */

import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { basename, join } from "node:path"
import { test } from "node:test"

import { validateJsonSchemaValue } from "@deepseek-ai/dsh-tools"

import { registerPmrTools } from "../lib/tools.js"
import { sha256Hex } from "../lib/state.js"

const setup = (storageRoot) => {
	const registered = []
	const ctx = {
		tools: {
			register: (def, options) => registered.push({ def, options })
		},
		llm: {}
	}
	const config = {
		storageRoot,
		maxInlineBytes: 65536,
		maxFileBytes: 65536,
		maxMarkdownBytes: 131072,
		cardWidthPx: 736,
		cdnRecommended: ["cdn.jsdelivr.net"]
	}
	const handles = registerPmrTools({ ctx, config, resolveVision: async () => true, runPreview: async () => ({ ok: true }) })
	const byName = Object.fromEntries(registered.map((r) => [r.def.name, r.def]))
	const session = { id: "s-test", header: { cwd: process.cwd() } }
	const exec = () => {
		const bag = { agent: { session }, concludeTurnCalls: 0 }
		return {
			agent: bag.agent,
			concludeTurn() { bag.concludeTurnCalls += 1 },
			bag
		}
	}
	return { registered, byName, session, exec, state: handles.stateFor(session) }
}

const educate = async (t) => {
	await t.byName["pmr.getStatus"].execute({}, t.exec())
}

test("render registration is vision-gated via when", () => {
	const t = setup()
	const render = t.registered.find((r) => r.def.name === "pmr.render")
	assert.notEqual(render, undefined)
	assert.equal(typeof render.options?.when, "function")
	const markdown = t.registered.find((r) => r.def.name === "pmr.markdown")
	assert.equal(markdown.options, undefined)
})

test("render refuses before education", async () => {
	const t = setup()
	await assert.rejects(() => t.byName["pmr.render"].execute({ html: "<p>x</p>" }, t.exec()), /pmr.getStatus/)
})

test("render refuses without a preview registration", async () => {
	const t = setup()
	await educate(t)
	await assert.rejects(() => t.byName["pmr.render"].execute({ html: "<p>x</p>" }, t.exec()), /no successful pmr.preview/)
})

test("render delivers inline html after a matching preview and chains versions", async () => {
	const t = setup()
	await educate(t)
	const html = "<h1>Report</h1><table><tr><th>a</th></tr></table>"
	t.state.preview = { sha256: sha256Hex(html), callId: "c-preview" }
	const e1 = t.exec()
	const v1 = await t.byName["pmr.render"].execute({ html, slot: "report", title: "T" }, e1)
	assert.equal(v1.delivered, "render")
	assert.equal(v1.slot, "report")
	assert.equal(v1.version, 1)
	assert.equal(v1.parentVersion, null)
	assert.equal(v1.sha256, sha256Hex(html))
	assert.equal(v1.html, html)
	assert.equal(e1.bag.concludeTurnCalls, 1)

	const htmlV2 = html + "<p>more</p>"
	t.state.preview = { sha256: sha256Hex(htmlV2), callId: "c-preview-2" }
	const e2 = t.exec()
	const v2 = await t.byName["pmr.render"].execute({ html: htmlV2, slot: "report" }, e2)
	assert.equal(v2.version, 2)
	assert.equal(v2.parentVersion, 1)
	assert.equal(e2.bag.concludeTurnCalls, 1)
})

test("render output passes its declared schema with null parentVersion and title", async () => {
	const t = setup()
	await educate(t)
	const html = "<p>card</p>"
	t.state.preview = { sha256: sha256Hex(html), callId: "c" }
	const schema = t.byName["pmr.render"].output.schema
	const v1 = await t.byName["pmr.render"].execute({ html, slot: "main" }, t.exec())
	assert.equal(v1.parentVersion, null)
	assert.equal(v1.title, null)
	assert.deepEqual(validateJsonSchemaValue(schema, v1, "value"), [])

	const htmlV2 = html + "<p>more</p>"
	t.state.preview = { sha256: sha256Hex(htmlV2), callId: "c2" }
	const v2 = await t.byName["pmr.render"].execute({ html: htmlV2, slot: "main", title: "T" }, t.exec())
	assert.equal(v2.parentVersion, 1)
	assert.deepEqual(validateJsonSchemaValue(schema, v2, "value"), [])
})

test("render meta projection is pure and carries the version chain", async () => {
	const t = setup()
	await educate(t)
	const html = "<p>card</p>"
	t.state.preview = { sha256: sha256Hex(html), callId: "c" }
	const value = await t.byName["pmr.render"].execute({ html, slot: "main" }, t.exec())
	const meta1 = t.byName["pmr.render"].output.presentationMeta({ html }, value)
	const meta2 = t.byName["pmr.render"].output.presentationMeta({ html }, value)
	assert.deepEqual(meta1, meta2)
	assert.equal(meta1.pmr.kind, "render")
	assert.equal(meta1.pmr.slot, "main")
	assert.equal(meta1.pmr.version, 1)
	assert.equal(meta1.pmr.parentVersion, null)
	assert.equal(meta1.pmr.html, html)
	assert.deepEqual(meta1.pmr.storage, { kind: "inline" })
	assert.equal(typeof meta1.pmr.sha256, "string")
	assert.equal(meta1.pmr.sha256.length, 64)
})

test("render model-facing content is a compact confirmation without html", async () => {
	const t = setup()
	await educate(t)
	const html = "<p>" + "x".repeat(4000) + "</p>"
	t.state.preview = { sha256: sha256Hex(html), callId: "c" }
	const value = await t.byName["pmr.render"].execute({ html }, t.exec())
	const content = t.byName["pmr.render"].output.render({ html }, value)
	const text = content[0].text
	assert.equal(text.includes("xxxx"), false)
	const parsed = JSON.parse(text)
	assert.equal(parsed.delivered, "render")
	assert.equal(parsed.slot, "main")
})

test("preview and render use the reported project directory, never the workspace", async (test) => {
	const dir = await mkdtemp(join(tmpdir(), "pmr-render-"))
	test.after(() => rm(dir, { recursive: true, force: true }))
	const repo = join(dir, "Demo Project")
	const cwd = join(repo, "nested")
	await mkdir(cwd, { recursive: true })
	execFileSync("git", ["init", "-q", repo])
	const root = join(dir, "drafts")
	const t = setup(root)
	t.session.header = { cwd }
	const { settings } = await t.byName["pmr.getStatus"].execute({}, t.exec())
	assert.equal(settings.storageDir, join(root, "Demo Project"))
	await mkdir(settings.storageDir, { recursive: true })
	const file = join(settings.storageDir, "card.html")
	const v1Html = "<p>version one</p>"
	await writeFile(file, v1Html, "utf8")
	await writeFile(join(cwd, "card.html"), "workspace decoy")
	await assert.rejects(() => t.byName["pmr.preview"].execute({ path: join(cwd, "card.html") }, t.exec()), /PMR project directory/)
	await assert.rejects(() => t.byName["pmr.render"].execute({ path: "../other/card.html" }, t.exec()), /PMR project directory/)
	const preview = await t.byName["pmr.preview"].execute({ path: file }, t.exec())
	assert.equal(preview.sha256, sha256Hex(v1Html))
	const value = await t.byName["pmr.render"].execute({ path: "card.html", slot: "f" }, t.exec())
	assert.equal(value.html, v1Html)
	assert.equal(value.version, 1)

	await writeFile(file, "<p>version two</p>", "utf8")
	await assert.rejects(
		() => t.byName["pmr.render"].execute({ path: "card.html", slot: "f" }, t.exec()),
		/content changed since preview/
	)
})

test("a non-Git session defaults to the central root and uses its directory name", async (test) => {
	const dir = await mkdtemp(join(tmpdir(), "pmr-plain-"))
	test.after(() => rm(dir, { recursive: true, force: true }))
	// The host may set TMPDIR inside its own checkout. Stop Git at the fixture boundary.
	const previousCeiling = process.env.GIT_CEILING_DIRECTORIES
	process.env.GIT_CEILING_DIRECTORIES = await realpath(tmpdir())
	test.after(() => {
		if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES
		else process.env.GIT_CEILING_DIRECTORIES = previousCeiling
	})
	const t = setup()
	t.session.header = { cwd: dir }
	const { settings } = await t.byName["pmr.getStatus"].execute({}, t.exec())
	assert.equal(settings.storageDir, join(homedir(), ".dsh", ".pmr", basename(dir)))
})

test("render rejects path+html and over-limit inline", async () => {
	const t = setup()
	await educate(t)
	await assert.rejects(() => t.byName["pmr.render"].execute({ path: "a.html", html: "<p/>" }, t.exec()), /exactly one/)
	const big = "<p>" + "y".repeat(70000) + "</p>"
	t.state.preview = { sha256: sha256Hex(big), callId: "c" }
	await assert.rejects(() => t.byName["pmr.render"].execute({ html: big }, t.exec()), /hard limit/)
})

const spillSetup = (store) => {
	const registered = []
	const ctx = {
		tools: { register: (def, options) => registered.push({ def, options }) },
		llm: {},
		get: (name) => {
			if (name === "spillStore") {
				if (store === "absent") throw new Error("service not found")
				return store
			}
			return undefined
		}
	}
	const config = {
		maxInlineBytes: 200,
		maxFileBytes: 100000,
		maxMarkdownBytes: 131072,
		cardWidthPx: 736,
		cdnRecommended: []
	}
	const handles = registerPmrTools({ ctx, config, resolveVision: async () => true })
	const byName = Object.fromEntries(registered.map((r) => [r.def.name, r.def]))
	const session = { id: "s-spill", header: { cwd: process.cwd() } }
	const exec = () => ({ agent: { session }, callId: "c1", signal: new AbortController().signal, concludeTurn() {} })
	return { byName, session, exec, state: handles.stateFor(session) }
}

test("oversized render spills through spillStore and omits inline html", async () => {
	let saved = null
	const t = spillSetup({
		saveText: async (spec) => {
			saved = spec
			return { locator: "/spill/pmr/main-v1.html", bytes: spec.content.length, retrievalHint: "read the file at /spill/pmr/main-v1.html" }
		}
	})
	await t.byName["pmr.getStatus"].execute({}, t.exec())
	const html = "<p>" + "z".repeat(500) + "</p>"
	t.state.preview = { sha256: sha256Hex(html), callId: "c" }
	const value = await t.byName["pmr.render"].execute({ html }, t.exec())
	assert.equal(value.storage.kind, "spill")
	assert.equal(value.storage.locator, "/spill/pmr/main-v1.html")
	assert.equal(value.html, undefined)
	assert.equal(saved.suggestedName, "main-v1.html")
	assert.equal(saved.owner.sessionId, "s-spill")
	const meta = t.byName["pmr.render"].output.presentationMeta({ html }, value)
	assert.equal(meta.pmr.storage.kind, "spill")
	assert.equal("html" in meta.pmr && meta.pmr.html !== undefined, false)
	assert.equal(meta.pmr.storage.retrievalHint.includes("/spill/pmr"), true)
})

test("oversized render falls back to inline when no spillStore is mounted", async () => {
	const t = spillSetup("absent")
	await t.byName["pmr.getStatus"].execute({}, t.exec())
	const html = "<p>" + "z".repeat(500) + "</p>"
	t.state.preview = { sha256: sha256Hex(html), callId: "c" }
	const value = await t.byName["pmr.render"].execute({ html }, t.exec())
	assert.equal(value.storage.kind, "inline")
	assert.equal(value.html, html)
})

test("oversized render falls back to inline when saveText rejects", async () => {
	const t = spillSetup({
		saveText: async () => {
			throw new Error("disk full")
		}
	})
	await t.byName["pmr.getStatus"].execute({}, t.exec())
	const html = "<p>" + "z".repeat(500) + "</p>"
	t.state.preview = { sha256: sha256Hex(html), callId: "c" }
	const value = await t.byName["pmr.render"].execute({ html }, t.exec())
	assert.equal(value.storage.kind, "inline")
	assert.equal(value.html, html)
})

test("render defaults the slot to main and trims the title", async () => {
	const t = setup()
	await educate(t)
	const html = "<p>s</p>"
	t.state.preview = { sha256: sha256Hex(html), callId: "c" }
	const value = await t.byName["pmr.render"].execute({ html, title: "  Spaced  " }, t.exec())
	assert.equal(value.slot, "main")
	assert.equal(value.title, "Spaced")
})

test("markdown model-facing output is compact while presentationMeta carries full text", async () => {
	const t = setup()
	await educate(t)
	const markdown = "# Summary\n\n" + "x".repeat(4000)
	const value = await t.byName["pmr.markdown"].execute({ markdown }, t.exec())
	const rendered = t.byName["pmr.markdown"].output.render({ markdown }, value)
	assert.equal(rendered[0].text.includes("xxxx"), false)
	const parsed = JSON.parse(rendered[0].text)
	assert.equal(parsed.delivered, "markdown")
	assert.equal(parsed.bytes, Buffer.byteLength(markdown, "utf8"))
	assert.equal(parsed.version, 1)
	const meta = t.byName["pmr.markdown"].output.presentationMeta({ markdown }, value)
	assert.equal(meta.pmr.kind, "markdown")
	assert.equal(meta.pmr.markdown, markdown)
})
