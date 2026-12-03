/**
 * The pmrFinal session-projection unit: the delivery fold registered on
 * ctx.sessionProjections so final answers survive host restarts AND render
 * immediately on cold/historical sessions via DSH's wire projection channel.
 *
 * The framework drives applyPmrEvent over every committed session event,
 * checkpoints the state per session (plain-JSON precondition), restores or
 * replays cold sessions on demand, and publishes the wire view (summary:false
 * so sidebar listings never load reply payloads) to useProjection("pmrFinal").
 * @module dsh-pmr/projection
 */

import { z } from "zod"

import { applyPmrEvent, initPmrState } from "./tracker.js"

const pmrMetaSchema = z.object({ kind: z.string() }).loose()

const callRecordSchema = z.object({
	name: z.string(),
	turn: z.number(),
	step: z.number().optional()
})

const resultRecordSchema = z.object({
	turn: z.number(),
	step: z.number().optional(),
	callId: z.string(),
	tool: z.string(),
	pmr: pmrMetaSchema
})

const pmrStateSchema = z.object({
	calls: z.record(z.string(), callRecordSchema),
	results: z.array(resultRecordSchema)
})

const pmrWireViewSchema = z.array(resultRecordSchema)

/** The pmrFinal unit registered on ctx.sessionProjections. */
export const pmrProjectionDefinition = {
	key: "pmrFinal",
	stateVersion: 2,
	stateSchema: pmrStateSchema,
	wire: {
		viewSchema: pmrWireViewSchema,
		view: (state) => state.results,
		summary: false
	},
	init: () => initPmrState(),
	apply: (state, event) => applyPmrEvent(state, event)
}
