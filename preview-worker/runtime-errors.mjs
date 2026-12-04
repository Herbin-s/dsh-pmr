// Chromium uses zero-based positions in the complete preview document. Only positions
// inside the original draft should be reported as editable HTML line/column numbers.
export function locationMapper(doc, draftStart, draftEnd, documentUrl) {
	const starts = [0]
	for (const newline of doc.matchAll(/\r\n|[\r\n]/g)) starts.push(newline.index + newline[0].length)
	const firstLine = starts.findLastIndex(offset => offset <= draftStart)
	return ({ url, lineNumber, columnNumber }) => {
		const document = url === documentUrl
		const source = document ? "preview-document" : url ? url.slice(0, 320) : "unknown"
		if (!Number.isInteger(lineNumber) || lineNumber < 0 || !Number.isInteger(columnNumber) || columnNumber < 0) return { source }
		const offset = starts[lineNumber] + columnNumber
		if (document && offset >= draftStart && offset < draftEnd) {
			return { source: "draft", line: lineNumber - firstLine + 1, column: (lineNumber === firstLine ? offset - draftStart : columnNumber) + 1 }
		}
		return { source, line: lineNumber + 1, column: columnNumber + 1 }
	}
}

// Keep the total even during an error storm, but do not retain arbitrary browser objects.
export function runtimeErrors(theme, locate) {
	let count = 0
	const samples = new Map()
	return {
		thrown(detail) {
			count++
			if (samples.size >= 20) return
			const { exception, stackTrace } = detail
			const frames = stackTrace?.callFrames ?? []
			const description = exception?.description ?? (exception && "value" in exception ? String(exception.value) : exception?.type ?? detail.text)
			samples.set(detail.exceptionId, {
				theme, kind: detail.text.includes("(in promise)") ? "unhandledrejection" : "exception",
				message: description.split(/\n\s+at /, 1)[0].slice(0, 500),
				...locate(detail.url ? detail : frames[0] ?? detail),
				stack: frames.slice(0, 5).map(frame => ({ functionName: frame.functionName.slice(0, 120), ...locate(frame) }))
			})
		},
		revoked(id) {
			// A Promise that acquired a handler during this pass is no longer unhandled.
			count = Math.max(0, count - 1)
			samples.delete(id)
		},
		report: () => ({ count, errors: [...samples.values()] })
	}
}
