import { execFile } from "node:child_process"
import { homedir } from "node:os"
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path"
import { promisify } from "node:util"

const git = promisify(execFile)
export const DEFAULT_STORAGE_ROOT = join(homedir(), ".dsh", ".pmr")

/** Match herbin-memory: use the worktree name, or the session directory outside Git. */
export async function projectDraftDir(cwd, root = DEFAULT_STORAGE_ROOT) {
	if (!isAbsolute(root)) throw new Error("PMR storageRoot must be an absolute directory")
	let project = resolve(cwd)
	try {
		const { stdout } = await git("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { timeout: 2000 })
		project = stdout.trimEnd()
	} catch {
		// Git is optional; plain directories are projects too.
	}
	return join(root, basename(project) || "default")
}

export function resolveDraftFile(dir, path) {
	const file = resolve(dir, path)
	const local = relative(dir, file)
	if (!local || local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local)) {
		throw new Error(`Use a working file under the PMR project directory: ${dir}`)
	}
	return file
}
