// omp plugin: GitLab MR reviews on top of Plannotator's code review.
// - /mr-review [tagged|mine] opens a list page of the open MRs you review or opened; its Review button starts one.
// - /mr-review <MR URL> and the mr_review tool start one review directly.
// Every review first checks the MR out under /tmp/reviews, as a git worktree of one shared clone per project
// (lib/checkout.ts), then starts a separate omp session on it in a tmux window (a detached tmux session when omp is not
// inside tmux; lib/tmux.ts). That session opens Plannotator's review UI for the MR with `/plannotator-review`, so
// its Ask AI and the user's feedback go to it, and reports the review page's URL back (lib/session.ts). Without
// tmux, the review opens in the current session instead, through Plannotator's `plannotator:request` event API
// (its Ask AI then uses a separate provider, as that API ties no session to it). The list page runs
// each review as a background job and polls its steps. The review page itself is Plannotator's, unchanged.
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { type Checkout, ensureCheckout, type Progress, REVIEWS_ROOT, type Step } from "./lib/checkout.ts";
import { listMrs, type Mode, mrDetail, type MrRef, parseMrUrl, run, username } from "./lib/gitlab.ts";
import { clearSession, liveSession, waitForSession, writeSession } from "./lib/session.ts";
import { describeTmux, openReviewWindow, REVIEW_URL_ENV, type TmuxPlace } from "./lib/tmux.ts";

const REQUEST_CHANNEL = "plannotator:request";
const OPENED_CHANNEL = "plannotator:session-opened";
const CLOSED_CHANNEL = "plannotator:session-closed";
const OPEN_WAIT_MS = 60_000;
/** How long the launcher waits for the omp it started in tmux to report the review page. */
const SESSION_WAIT_MS = 90_000;
const JOB_KEEP_MS = 10 * 60_000;

type ReviewResult = { approved: boolean; feedback?: string; annotations?: unknown[]; platform?: true };
type PlannotatorResponse = { status: "handled"; result: ReviewResult } | { status: "unavailable" | "error"; error?: string };
type Opened = { url: string; sessionId: string };
/** Where a review went: its own omp session in tmux, or Plannotator in this session (`why` says why). */
type Launched = { url: string; checkout: Checkout; opened?: Opened } & (
	| { where: "here"; why: string }
	| { where: "tmux"; tmux: Exclude<TmuxPlace, { kind: "none" }> }
);
/** A review started from the list page, polled by it until `endedAt` is set. */
type Job = {
	id: string;
	url: string;
	step: Step | "done";
	line: string;
	startedAt: number;
	endedAt?: number;
	error?: string;
	result?: { reference: string; dir: string; action: Checkout["action"]; reviewUrl: string | null; message: string };
};

const refKey = (ref: MrRef) => `${ref.host}/${ref.project}!${ref.iid}`;

export default function mrReviews(pi: ExtensionAPI) {
	let ctx: ExtensionContext | undefined;
	/** The MR this omp was started to review, if any; a /mr-review of it opens here instead of in tmux. */
	let ownReview: string | undefined;
	/** That MR's checkout, once looked up; the review page itself is opened by `/plannotator-review`. */
	let ownCheckout: Promise<Checkout> | undefined;
	let ownContext: string | undefined;
	/** The Plannotator review of that MR, once open; its URL goes to the launcher through lib/session.ts. */
	let ownSessionId: string | undefined;
	pi.on("session_start", async (_event, c) => {
		ctx = c;
		// This omp was started by openReviewWindow for one MR, with `/plannotator-review <url>` as its first
		// prompt. The variable is consumed so subagents and processes this session starts do not claim it.
		const mrUrl = process.env[REVIEW_URL_ENV];
		if (!mrUrl) return;
		delete process.env[REVIEW_URL_ENV];
		const ref = parseMrUrl(mrUrl);
		if (!ref) return notify(`${REVIEW_URL_ENV} is not a GitLab MR URL: ${mrUrl}`, "error");
		ownReview = refKey(ref);
		// The launcher checked the MR out moments ago; reuse that checkout rather than fetching again.
		ownCheckout = ensureCheckout(ref, () => {}, { fetch: false });
		const me = username();
		ownCheckout.then(
			async (checkout) => {
				ownContext = reviewContext(ref, checkout, await me);
			},
			(err) => notify(`MR review: could not look up ${ref.url}: ${err instanceof Error ? err.message : String(err)}`, "error"),
		);
	});

	pi.events.on(OPENED_CHANNEL, (data) => {
		const opened = data as { id?: string; url?: string; action?: string; requestId?: string };
		// Only the review `/plannotator-review` opened for this omp's own MR: no request of ours, not yet recorded.
		if (!ownCheckout || ownSessionId || opened?.action !== "code-review" || opened.requestId || !opened.url || !opened.id) return;
		ownSessionId = opened.id;
		void ownCheckout.then((checkout) => writeSession(checkout.dir, { url: opened.url!, sessionId: opened.id! })).catch(() => {});
	});
	pi.events.on(CLOSED_CHANNEL, (data) => {
		const closed = data as { id?: string };
		if (!ownCheckout || !ownSessionId || closed?.id !== ownSessionId) return;
		ownSessionId = undefined;
		void ownCheckout.then((checkout) => clearSession(checkout.dir)).catch(() => {});
	});
	// Every turn of the review's own session, Ask AI questions included, knows whose MR it is.
	pi.on("before_agent_start", async (event) => (ownContext ? { systemPrompt: [...event.systemPrompt, ownContext] } : undefined));

	const notify = (msg: string, type: "info" | "warning" | "error" = "info") => {
		try {
			ctx?.ui.notify(msg, type);
		} catch {}
	};

	/** omp starts a turn for an idle session only when no deliverAs is given. */
	const deliver = (text: string) => {
		let idle = false;
		try {
			idle = ctx?.isIdle() ?? false;
		} catch {}
		pi.sendUserMessage(text, idle ? undefined : { deliverAs: "followUp" });
	};

	/** Who owns the MR and what the agent may do with it. */
	function whoseMr(checkout: Checkout, me: string) {
		return checkout.author === me
			? `This is my own MR. The notes are what I want changed; the checkout ${checkout.dir} is on branch ${checkout.branch} at the MR head.`
			: `This is @${checkout.author}'s MR, not mine. The notes are my review of it: do not push to their branch; help me turn them into GitLab review comments or replies when I ask.`;
	}

	function reviewContext(ref: MrRef, checkout: Checkout, me: string) {
		return [
			`# MR review session`,
			`This session reviews ${checkout.reference} (${checkout.title}), ${ref.url}, in Plannotator. Questions from its Ask AI panel and the review's feedback arrive here.`,
			`Checkout: ${checkout.dir} (branch ${checkout.branch} at ${checkout.sha.slice(0, 9)}, target ${checkout.targetBranch}); the MR's changes are \`git diff origin/${checkout.targetBranch}...HEAD\`.`,
			whoseMr(checkout, me),
		].join("\n");
	}

	function deliverResult(ref: MrRef, checkout: Checkout, me: string, result: ReviewResult) {
		const comments = Array.isArray(result.annotations) && result.annotations.length ? ` (${result.annotations.length} comments)` : "";
		const feedback = result.feedback?.trim() ?? "";
		if (!result.approved && !feedback) {
			notify(`MR review of ${checkout.reference} closed with no feedback.`);
			return;
		}
		const label = result.platform ? "Review posted to GitLab" : result.approved ? `Approved${feedback ? " with notes" : ""}` : `Changes requested${comments}`;
		const whose = whoseMr(checkout, me);
		deliver(
			[
				`## MR review: ${checkout.reference} (${checkout.title}) — ${label}`,
				`${ref.url}`,
				`Checkout: ${checkout.dir} (${checkout.sha.slice(0, 9)}, target ${checkout.targetBranch})`,
				whose,
				feedback ? `\n${feedback}` : "",
			].join("\n"),
		);
	}

	/**
	 * Checks the MR out and starts its review in a new omp session in tmux, then waits for that session to
	 * report the review page. Without tmux, or for this session's own MR, the review opens in this session.
	 */
	async function launchReview(ref: MrRef, progress: Progress): Promise<Launched> {
		const checkout = await ensureCheckout(ref, progress);
		if (checkout.action === "kept-dirty") {
			notify(`${checkout.dir} has local edits, so it was fetched but left on its current commit.`, "warning");
		}
		const { url } = ref;
		if (ownReview === refKey(ref)) {
			return { url, checkout, where: "here", why: "this session was started for it", opened: await openPlannotator(ref, checkout, progress) };
		}
		progress(`Starting omp for ${checkout.reference} in tmux`, "launch");
		const since = Date.now();
		const tmux = await openReviewWindow(checkout.dir, ref.project, ref.iid, url);
		if (tmux.kind === "none") {
			return { url, checkout, where: "here", why: describeTmux(tmux), opened: await openPlannotator(ref, checkout, progress) };
		}
		if (tmux.omp === "running") {
			const live = await liveSession(checkout.dir);
			return { url, checkout, where: "tmux", tmux, opened: live?.url ? { url: live.url, sessionId: live.sessionId ?? "" } : undefined };
		}
		progress(`Waiting for omp in ${tmux.target} to open the review`, "open");
		const state = await waitForSession(checkout.dir, since, SESSION_WAIT_MS);
		if (state?.error) throw new Error(`omp in ${tmux.target}: ${state.error}`);
		return { url, checkout, where: "tmux", tmux, opened: state?.url ? { url: state.url, sessionId: state.sessionId ?? "" } : undefined };
	}

	/** What happened, in a sentence or two for the user. */
	function describeLaunch(launched: Launched): string {
		const { checkout, opened } = launched;
		const r = checkout.reference;
		let what: string;
		if (launched.where === "here") {
			what = `Review of ${r} opened in this session at ${opened!.url} (${launched.why}); your feedback arrives here.`;
		} else {
			const { tmux } = launched;
			if (opened) {
				what =
					tmux.omp === "running"
						? `Review of ${r} is already open at ${opened.url}, in ${describeTmux(tmux)}.`
						: `Review of ${r} opened at ${opened.url} from its own omp session, ${describeTmux(tmux)}; your feedback goes to that session.`;
			} else {
				what =
					tmux.omp === "running"
						? `omp already runs in ${tmux.target} with no open review of ${r}; run /plannotator-review ${launched.url} there, or quit that omp and start the review again.`
						: `omp started in ${describeTmux(tmux)}, but it did not report the review page within ${SESSION_WAIT_MS / 1000}s; look at that window.`;
			}
		}
		return `${what} Checkout: ${checkout.dir} (${checkout.action}).`;
	}

	/** Opens Plannotator's review of `checkout` in this session; resolves once the review page is open. */
	async function openPlannotator(ref: MrRef, checkout: Checkout, progress: Progress): Promise<Opened> {
		const me = await username();
		const requestId = `mr-review-${randomBytes(6).toString("hex")}`;
		progress(`Opening the review for ${checkout.reference}`, "open");
		const opened = await requestReview(ref, checkout, me, requestId).catch(async (err: unknown) => {
			await writeSession(checkout.dir, { error: err instanceof Error ? err.message : String(err) }).catch(() => {});
			throw err;
		});
		await writeSession(checkout.dir, opened).catch(() => {});
		return opened;
	}

	function requestReview(ref: MrRef, checkout: Checkout, me: string, requestId: string): Promise<Opened> {
		return new Promise<Opened>((resolve, reject) => {
			let settled = false;
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				off();
				reject(new Error(`Plannotator did not open a review within ${OPEN_WAIT_MS / 1000}s. Is the Plannotator plugin enabled?`));
			}, OPEN_WAIT_MS);
			const off = pi.events.on(OPENED_CHANNEL, (data) => {
				const opened = data as { id?: string; url?: string; requestId?: string };
				if (opened?.requestId !== requestId || settled) return;
				settled = true;
				clearTimeout(timer);
				off();
				resolve({ url: opened.url ?? "", sessionId: opened.id ?? "" });
			});
			pi.events.emit(REQUEST_CHANNEL, {
				requestId,
				action: "code-review",
				payload: { cwd: checkout.dir, prUrl: ref.url },
				respond: (response: PlannotatorResponse) => {
					if (response.status === "handled") {
						void clearSession(checkout.dir).catch(() => {});
						deliverResult(ref, checkout, me, response.result);
						return;
					}
					const error = response.error ?? response.status;
					if (!settled) {
						settled = true;
						clearTimeout(timer);
						off();
						reject(new Error(`Plannotator: ${error}`));
					} else {
						notify(`MR review of ${checkout.reference} failed: ${error}`, "error");
					}
				},
			});
		});
	}

	// ---------- list page ----------

	const token = randomBytes(16).toString("hex");
	let server: Server | undefined;
	let serverUrl: Promise<string> | undefined;
	const page = () => readFileSync(join(import.meta.dirname, "page.html"), "utf8");
	const send = (res: ServerResponse, status: number, body: string, type = "application/json") => {
		res.writeHead(status, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store" });
		res.end(body);
	};
	const json = (res: ServerResponse, body: unknown, status = 200) => send(res, status, JSON.stringify(body));
	const readBody = (req: IncomingMessage) =>
		new Promise<string>((resolve, reject) => {
			let data = "";
			req.on("data", (chunk) => {
				data += chunk;
				if (data.length > 16_384) req.destroy(new Error("body too large"));
			});
			req.on("end", () => resolve(data));
			req.on("error", reject);
		});

	const jobs = new Map<string, Job>();

	/** Starts a review in the background, or returns the one already running for that MR. */
	function startJob(ref: MrRef): Job {
		const now = Date.now();
		for (const [id, j] of jobs) if (j.endedAt && now - j.endedAt > JOB_KEEP_MS) jobs.delete(id);
		for (const j of jobs.values()) if (j.url === ref.url && !j.endedAt) return j;
		const job: Job = { id: randomBytes(6).toString("hex"), url: ref.url, step: "lookup", line: "Starting", startedAt: now };
		jobs.set(job.id, job);
		void launchReview(ref, (line, step) => {
			job.line = line;
			job.step = step;
			ctx?.ui.setStatus("mr-review", line);
		})
			.then((launched) => {
				const message = describeLaunch(launched);
				const { checkout } = launched;
				job.result = { reference: checkout.reference, dir: checkout.dir, action: checkout.action, reviewUrl: launched.opened?.url ?? null, message };
				job.step = "done";
				notify(message);
			})
			.catch((err) => {
				job.error = err instanceof Error ? err.message : String(err);
				notify(`MR review failed: ${job.error}`, "error");
			})
			.finally(() => {
				job.endedAt = Date.now();
				ctx?.ui.setStatus("mr-review", undefined);
			});
		return job;
	}

	function checkoutNames(): Set<string> {
		try {
			return new Set(readdirSync(REVIEWS_ROOT));
		} catch {
			return new Set();
		}
	}

	async function handle(req: IncomingMessage, res: ServerResponse) {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		if (url.searchParams.get("t") !== token) return send(res, 403, "forbidden", "text/plain");
		try {
			if (url.pathname === "/") return send(res, 200, page(), "text/html");
			if (url.pathname === "/api/mrs") {
				const mode: Mode = url.searchParams.get("mode") === "mine" ? "mine" : "tagged";
				const [me, mrs] = await Promise.all([username(), listMrs(mode)]);
				const local = checkoutNames();
				return json(res, {
							me,
							mode,
							root: REVIEWS_ROOT,
							mrs: mrs.map((m) => {
								const project = m.references.full.split("!")[0]!;
								const dirName = `${project.split("/").pop()}-mr${m.iid}`;
								return {
									projectId: m.project_id,
									project,
									iid: m.iid,
									ref: m.references.full,
									title: m.title,
									url: m.web_url,
									author: m.author.username,
									reviewers: m.reviewers.map((r) => r.username),
									draft: m.draft,
									updated: m.updated_at,
									created: m.created_at,
									source: m.source_branch,
									target: m.target_branch,
									notes: m.user_notes_count,
									checkout: local.has(dirName) ? join(REVIEWS_ROOT, dirName) : null,
								};
							}),
						});
			}
			if (url.pathname === "/api/detail") {
				return json(res, await mrDetail(Number(url.searchParams.get("p")), Number(url.searchParams.get("iid"))));
			}
			if (url.pathname === "/api/review" && req.method === "POST") {
				const { url: mrUrl } = JSON.parse(await readBody(req)) as { url?: string };
				const ref = mrUrl ? parseMrUrl(mrUrl) : undefined;
				if (!ref) return json(res, { ok: false, error: "not a GitLab MR URL" }, 400);
				return json(res, { ok: true, job: startJob(ref) });
			}
			if (url.pathname === "/api/job") {
				const job = jobs.get(url.searchParams.get("id") ?? "");
				return job ? json(res, job) : json(res, { ok: false, error: "no such job" }, 404);
			}
			if (url.pathname === "/api/jobs") return json(res, [...jobs.values()]);
			return send(res, 404, "not found", "text/plain");
		} catch (err) {
			return json(res, { ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
		}
	}

	/** Starts the list page's server once per omp process, on a random local port. */
	function ensureServer(): Promise<string> {
		serverUrl ??= new Promise((resolve, reject) => {
			server = createServer((req, res) => void handle(req, res));
			server.on("error", reject);
			server.listen(0, "127.0.0.1", () => {
				server!.unref();
				resolve(`http://127.0.0.1:${(server!.address() as AddressInfo).port}/?t=${token}`);
			});
		});
		return serverUrl;
	}

	// Same switch Plannotator honors, so a remote or headless session opens no browser for the list either.
	const openInBrowser = (url: string) => {
		if (process.env.PLANNOTATOR_BROWSER !== "none") void run("open", [url]);
	};

	// ---------- entry points ----------

	pi.registerCommand("mr-review", {
		description: "GitLab MR reviews: no argument or `tagged` lists MRs you review, `mine` lists your open MRs, a MR URL reviews that MR (checked out under /tmp/reviews)",
		getArgumentCompletions: (prefix) =>
			["tagged", "mine"].filter((a) => a.startsWith(prefix.trim())).map((a) => ({ value: a, label: a })),
		handler: async (args, c) => {
			ctx = c;
			const arg = (args ?? "").trim();
			const ref = parseMrUrl(arg);
			if (ref) {
				try {
					c.ui.notify(describeLaunch(await launchReview(ref, (line) => c.ui.setStatus("mr-review", line))), "info");
				} catch (err) {
					c.ui.notify(`MR review failed: ${err instanceof Error ? err.message : String(err)}`, "error");
				} finally {
					c.ui.setStatus("mr-review", undefined);
				}
				return;
			}
			if (arg && arg !== "tagged" && arg !== "mine") {
				c.ui.notify("Usage: /mr-review [tagged|mine|<GitLab MR URL>]", "warning");
				return;
			}
			const url = `${await ensureServer()}#${arg || "tagged"}`;
			openInBrowser(url);
			c.ui.notify(`MR list opened at ${url}`, "info");
		},
	});

	pi.registerTool({
		name: "mr_review",
		label: "MR review",
		description:
			"Open a GitLab merge request for review, after checking it out under /tmp/reviews/<project>-mr<iid> (a git worktree of one shared clone per project). The review runs in a new omp session in a tmux window on that checkout, which opens the Plannotator code review UI and receives the user's feedback; without tmux it opens in this session and the feedback arrives here later as a message. Returns once the review page is open. Use this instead of the plannotator tool for any GitLab MR URL. End your turn after calling it.",
		parameters: pi.zod.object({ url: pi.zod.string().describe("The GitLab MR URL, e.g. https://gitlab.com/group/project/-/merge_requests/123") }),
		async execute(_id, params, _signal, onUpdate, c) {
			ctx = c;
			const ref = parseMrUrl(params.url);
			if (!ref) throw new Error(`Not a GitLab MR URL: ${params.url}`);
			const launched = await launchReview(ref, (line) => onUpdate?.({ content: [{ type: "text", text: line }], details: undefined }));
			const { checkout } = launched;
			const note = {
				"kept-dirty": " It has local edits, so it was fetched but left on its current commit.",
				cloned: " The project was cloned for the first time, then a worktree added.",
				"fallback-clone": " The shared clone failed, so it is a standalone full clone.",
				added: " A new worktree on the project's shared clone.",
				updated: " Reused and moved to the MR head.",
				reused: " Reused as it was.",
			}[checkout.action];
			const after =
				launched.where === "here"
					? "The user's review arrives later as a message."
					: "The user's feedback goes to that session; nothing arrives here.";
			return {
				content: [
					{
						type: "text",
						text: `${describeLaunch(launched)} ${checkout.title}, by @${checkout.author}; branch ${checkout.branch} at ${checkout.sha.slice(0, 9)}, target ${checkout.targetBranch}.${note} ${after}`,
					},
				],
				details: undefined,
			};
		},
	});

	// A GitLab MR URL handed to the plannotator tool goes through mr_review instead, so it gets its checkout.
	pi.on("tool_call", async (event) => {
		if (event.toolName !== "plannotator") return;
		const input = event.input as { action?: string; target?: unknown };
		if (input.action !== "review" || typeof input.target !== "string" || !parseMrUrl(input.target)) return;
		return { block: true, reason: `GitLab MRs are reviewed with the mr_review tool, which checks the MR out under ${REVIEWS_ROOT} first. Call mr_review with url "${input.target}".` };
	});

}
