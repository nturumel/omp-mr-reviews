// GitLab access through `glab api`, so the user's existing glab login is the only credential.
import { execFile } from "node:child_process";

export type Run = { code: number; stdout: string; stderr: string };

/** Runs a command without a shell; never throws, the caller reads `code`. */
export function run(cmd: string, args: string[], opts: { cwd?: string; timeoutMs?: number } = {}): Promise<Run> {
	return new Promise((resolve) => {
		execFile(
			cmd,
			args,
			{ cwd: opts.cwd, timeout: opts.timeoutMs ?? 60_000, maxBuffer: 64 << 20, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
			(err, stdout, stderr) => {
				const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0;
				resolve({ code, stdout: String(stdout), stderr: String(stderr || (err && !stderr ? err.message : "")) });
			},
		);
	});
}

export async function api<T>(path: string): Promise<T> {
	const r = await run("glab", ["api", path]);
	if (r.code !== 0) throw new Error(`glab api ${path}: ${r.stderr.trim() || `exit ${r.code}`}`);
	return JSON.parse(r.stdout) as T;
}

let me: Promise<string> | undefined;
export const username = () => (me ??= api<{ username: string }>("user").then((u) => u.username));

export type MrRef = { host: string; project: string; iid: number; url: string };

const MR_URL = /^https?:\/\/([^/\s]+)\/(.+?)\/-\/merge_requests\/(\d+)/;

/** `https://gitlab.com/<group>/<project>/-/merge_requests/<iid>` with any trailing path, query or fragment. */
export function parseMrUrl(text: string): MrRef | undefined {
	const m = MR_URL.exec(text.trim());
	if (!m) return undefined;
	const [, host, project, iid] = m;
	return { host: host!, project: project!, iid: Number(iid), url: `https://${host}/${project}/-/merge_requests/${iid}` };
}

export const enc = (project: string) => encodeURIComponent(project);

type User = { username: string; name: string };
export type ApiMr = {
	id: number;
	iid: number;
	project_id: number;
	title: string;
	web_url: string;
	draft: boolean;
	author: User;
	reviewers: User[];
	source_branch: string;
	target_branch: string;
	updated_at: string;
	created_at: string;
	detailed_merge_status?: string;
	has_conflicts?: boolean;
	user_notes_count: number;
	references: { full: string };
	sha: string;
	head_pipeline?: { status: string; web_url: string } | null;
	diverged_commits_count?: number;
};

export type Mode = "tagged" | "mine";

/** Open MRs the user is a requested reviewer on (and did not open), or open MRs the user opened. */
export async function listMrs(mode: Mode): Promise<ApiMr[]> {
	const me = await username();
	const query =
		mode === "tagged"
			? `merge_requests?scope=all&state=opened&reviewer_username=${encodeURIComponent(me)}&per_page=100&order_by=updated_at`
			: `merge_requests?scope=created_by_me&state=opened&per_page=100&order_by=updated_at`;
	const mrs = await api<ApiMr[]>(query);
	return mode === "tagged" ? mrs.filter((m) => m.author.username !== me) : mrs;
}

export type ReviewerState = { username: string; name: string; state: string };
export type MrDetail = {
	pipeline: string | null;
	pipelineUrl: string | null;
	mergeStatus: string | null;
	conflicts: boolean;
	behind: number | null;
	approvedBy: string[];
	approvalsLeft: number | null;
	reviewers: ReviewerState[];
	unresolved: number;
	unresolvedMine: number;
	discussionsCapped: boolean;
};

type Discussion = { notes: { author: User; resolvable: boolean; resolved?: boolean; system: boolean }[] };

/** The per-MR facts the list page shows; one MR's calls run in parallel. */
export async function mrDetail(projectId: number, iid: number): Promise<MrDetail> {
	const me = await username();
	const base = `projects/${projectId}/merge_requests/${iid}`;
	const [mr, approvals, reviewers, discussions] = await Promise.all([
		api<ApiMr>(`${base}?include_diverged_commits_count=true`),
		api<{ approved_by: { user: User }[]; approvals_left?: number }>(`${base}/approvals`).catch(() => null),
		api<{ user: User; state: string }[]>(`${base}/reviewers`).catch(() => []),
		api<Discussion[]>(`${base}/discussions?per_page=100`).catch(() => []),
	]);
	const open = discussions.filter((d) => d.notes[0]?.resolvable && !d.notes[0].resolved && !d.notes[0].system);
	return {
		pipeline: mr.head_pipeline?.status ?? null,
		pipelineUrl: mr.head_pipeline?.web_url ?? null,
		mergeStatus: mr.detailed_merge_status ?? null,
		conflicts: !!mr.has_conflicts,
		behind: mr.diverged_commits_count ?? null,
		approvedBy: approvals?.approved_by.map((a) => a.user.username) ?? [],
		approvalsLeft: approvals?.approvals_left ?? null,
		reviewers: reviewers.map((r) => ({ username: r.user.username, name: r.user.name, state: r.state })),
		unresolved: open.length,
		unresolvedMine: open.filter((d) => d.notes[0]!.author.username === me).length,
		discussionsCapped: discussions.length >= 100,
	};
}
