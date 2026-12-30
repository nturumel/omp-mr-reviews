// Each review runs in its own omp session, in a tmux window (inside tmux) or a detached tmux session (outside
// it) on the MR's checkout. The window's shell runs `OMP_MR_REVIEW_URL=<url> omp '/plannotator-review <url>'`:
// omp runs Plannotator's own command as its first prompt, which ties the review's Ask AI to that session ("Ask
// this session") and sends the user's feedback there. That omp's mr-reviews extension sees the variable, reports
// the review page's URL back to the launcher and tells the agent whose MR it is. A second review of the same MR
// reuses the window: if omp still runs there it is left alone, otherwise omp is started again in it.
import { run } from "./gitlab.ts";

export const REVIEW_URL_ENV = "OMP_MR_REVIEW_URL";

export type TmuxPlace =
	| { kind: "window" | "session"; target: string; created: boolean; omp: "started" | "running" }
	| { kind: "none"; reason: string };

/** tmux names may not contain `.` or `:`, which address panes and windows. */
const tmuxName = (s: string) => s.replace(/[^A-Za-z0-9_-]+/g, "-");
const shellQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

async function tmux(args: string[]) {
	const r = await run("tmux", args, { timeoutMs: 10_000 });
	if (r.code !== 0) throw new Error(`tmux ${args[0]}: ${r.stderr.trim() || `exit ${r.code}`}`);
	return r.stdout.trim();
}

/** Starts omp on the review in `target`'s shell, unless omp already runs there. */
async function ensureOmp(target: string, mrUrl: string): Promise<"started" | "running"> {
	const command = await tmux(["display-message", "-p", "-t", target, "#{pane_current_command}"]);
	if (command === "omp") return "running";
	await tmux(["send-keys", "-t", target, `${REVIEW_URL_ENV}=${shellQuote(mrUrl)} omp ${shellQuote(`/plannotator-review ${mrUrl}`)}`, "Enter"]);
	return "started";
}

/** Opens (or finds) the review's tmux place on `dir` and runs omp on `mrUrl` there, without moving the user's focus. */
export async function openReviewWindow(dir: string, project: string, iid: number, mrUrl: string): Promise<TmuxPlace> {
	const name = tmuxName(`mr-${project.split("/").pop()}-${iid}`);
	try {
		if (process.env.TMUX) {
			// The session this omp runs in: the pane's own, not whichever client was used last.
			const pane = process.env.TMUX_PANE;
			const session = await tmux(["display-message", "-p", ...(pane ? ["-t", pane] : []), "#{session_name}"]);
			const target = `${session}:${name}`;
			const windows = (await tmux(["list-windows", "-t", `${session}:`, "-F", "#{window_name}"])).split("\n");
			const created = !windows.includes(name);
			if (created) await tmux(["new-window", "-d", "-t", `${session}:`, "-n", name, "-c", dir]);
			return { kind: "window", target, created, omp: await ensureOmp(target, mrUrl) };
		}
		const created = (await run("tmux", ["has-session", "-t", `=${name}`], { timeoutMs: 10_000 })).code !== 0;
		if (created) await tmux(["new-session", "-d", "-s", name, "-c", dir]);
		return { kind: "session", target: name, created, omp: await ensureOmp(`=${name}:`, mrUrl) };
	} catch (err) {
		return { kind: "none", reason: err instanceof Error ? err.message : String(err) };
	}
}

/** One line for the user: where the review's omp session runs. */
export function describeTmux(place: TmuxPlace): string {
	if (place.kind === "none") return `no tmux window: ${place.reason}`;
	const where = place.kind === "window" ? `tmux window ${place.target}` : `tmux session ${place.target}`;
	const state = place.omp === "running" ? "omp already running there" : `${place.created ? "opened" : "reused"}, omp started`;
	return `${where} (${state})${place.kind === "session" ? `: tmux attach -t ${place.target}` : ""}`;
}
