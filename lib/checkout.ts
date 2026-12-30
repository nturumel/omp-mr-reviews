// One checkout per MR under /tmp/reviews, at the MR's head. Every MR of a project is a git worktree of one
// shared bare repository under /tmp/reviews/.repos, so the project is cloned once and each further MR costs
// one fetch and a checkout. A second review of the same MR reuses its worktree and moves it to the current
// head, unless someone has edited files in it. When the shared repository or its worktree cannot be set up,
// the MR gets a standalone full clone instead. Full clones (fallback ones, and those made before worktrees:
// a `.git` directory rather than a `.git` file) are refreshed in place on later reviews.
//
// Everything that changes the shared repository (clone, fetch, worktree add, branch moves) runs under a
// lock file next to it, because several omp processes (the launcher and each review's own session) and
// several MRs of one project can check out at the same time, and concurrent git writes to one repository
// fail on ref locks.
import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { api, enc, type MrRef, run } from "./gitlab.ts";

export const REVIEWS_ROOT = process.env.MR_REVIEWS_ROOT || "/tmp/reviews";
const REPOS_ROOT = join(REVIEWS_ROOT, ".repos");
const LONG_MS = 1_800_000;

export type Checkout = {
	dir: string;
	sha: string;
	branch: string;
	targetBranch: string;
	author: string;
	title: string;
	reference: string;
	/** The shared repository this checkout is a worktree of; null for a standalone full clone. */
	repo: string | null;
	/**
	 * What happened: the project's first clone plus a new worktree, a new worktree on the existing clone, a
	 * standalone full clone because the worktree failed, a checkout moved to the MR head, one left as it was
	 * because it has local edits, or one reused unfetched.
	 */
	action: "cloned" | "added" | "fallback-clone" | "updated" | "kept-dirty" | "reused";
};

/** The stages of starting a review, in order; the list page draws them as a progress track. */
export type Step = "lookup" | "checkout" | "launch" | "open";
export type Progress = (line: string, step: Step) => void;
/** `fetch: false` reuses an existing checkout as it is, without touching the network or the repository. */
export type CheckoutOptions = { fetch?: boolean };

type Project = { id: number; path: string; path_with_namespace: string; ssh_url_to_repo: string; http_url_to_repo: string };
type Mr = { sha: string; target_branch: string; title: string; author: { username: string }; references: { full: string } };

export function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * `/tmp/reviews/<project>-mr<iid>`; the namespace is added only when a checkout of another project already
 * holds that name. A directory git cannot read keeps the short name: the checkout sets it aside.
 */
async function dirFor(project: Project, iid: number): Promise<string> {
	const short = join(REVIEWS_ROOT, `${project.path}-mr${iid}`);
	if (!existsSync(short)) return short;
	const origin = await run("git", ["-C", short, "remote", "get-url", "origin"]);
	if (origin.code !== 0 || [project.ssh_url_to_repo, project.http_url_to_repo].includes(origin.stdout.trim())) return short;
	return join(REVIEWS_ROOT, `${project.path_with_namespace.replaceAll("/", "_")}-mr${iid}`);
}

const repoFor = (ref: MrRef, project: Project) => join(REPOS_ROOT, `${ref.host}_${project.path_with_namespace.replaceAll("/", "_")}.git`);

/** Outside `refs/remotes/origin/*`, so `fetch --prune` never drops another MR's head. */
const mrRefName = (iid: number) => `refs/mr-reviews/${iid}`;

async function git(dir: string, args: string[], timeoutMs = 600_000) {
	const r = await run("git", ["-C", dir, ...args], { timeoutMs });
	if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.trim() || `exit ${r.code}`}`);
	return r.stdout.trim();
}

/** True when `dir` is a working tree git can still open (a worktree whose repository is gone is not). */
async function usable(dir: string): Promise<boolean> {
	const r = await run("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"]);
	return r.code === 0 && r.stdout.trim() === "true";
}

/**
 * Runs `fn` holding `path` as a lock file across processes. A lock whose owner died is broken; an empty one
 * (owner killed between creating and writing it) is broken once it is 10 s old.
 */
async function withLock<T>(path: string, onWait: () => void, fn: () => Promise<T>): Promise<T> {
	let waited = false;
	for (;;) {
		try {
			await writeFile(path, `${process.pid}\n`, { flag: "wx" });
			break;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
			const owner = Number((await readFile(path, "utf8").catch(() => "")).trim());
			const age = await stat(path).then((s) => Date.now() - s.mtimeMs, () => 0);
			if (owner ? !alive(owner) : age > 10_000) {
				await rm(path, { force: true });
				continue;
			}
			if (!waited) onWait();
			waited = true;
			await sleep(500);
		}
	}
	try {
		return await fn();
	} finally {
		await rm(path, { force: true });
	}
}

/** Moves `dir` out of the way under a unique name, so nothing in it is lost. */
async function setAside(dir: string, why: string, progress: Progress) {
	const aside = `${dir}.${why}-${Date.now()}`;
	await rename(dir, aside);
	progress(`Moved ${dir} to ${aside} (${why})`, "checkout");
}

/** Clones the project as a bare repository with origin's branches under refs/remotes/origin. */
async function cloneRepo(repo: string, url: string) {
	await mkdir(REPOS_ROOT, { recursive: true });
	// Cloned under a temporary name and renamed when complete, so a failed clone never looks reusable.
	const partial = `${repo}.partial-${process.pid}`;
	await rm(partial, { recursive: true, force: true });
	try {
		const init = await run("git", ["init", "-q", "--bare", partial]);
		if (init.code !== 0) throw new Error(`git init ${partial}: ${init.stderr.trim()}`);
		await git(partial, ["remote", "add", "origin", url]);
		await git(partial, ["fetch", "-q", "origin"], LONG_MS);
		await git(partial, ["remote", "set-head", "origin", "--auto"]);
		await rename(partial, repo);
	} catch (err) {
		await rm(partial, { recursive: true, force: true });
		throw err;
	}
}

/** Clones the project into `dir` as a standalone full clone, on branch `branch` at the MR head. */
async function cloneFull(dir: string, url: string, iid: number, branch: string) {
	// Cloned under a temporary name and renamed when complete, so a failed clone never looks reusable.
	const partial = `${dir}.partial-${process.pid}`;
	await rm(partial, { recursive: true, force: true });
	try {
		const clone = await run("git", ["clone", "-q", "--no-checkout", url, partial], { timeoutMs: LONG_MS });
		if (clone.code !== 0) throw new Error(`git clone ${url}: ${clone.stderr.trim() || `exit ${clone.code}`}`);
		await git(partial, ["fetch", "-q", "origin", `+refs/merge-requests/${iid}/head:${mrRefName(iid)}`]);
		await git(partial, ["checkout", "-q", "-B", branch, mrRefName(iid)]);
		await rename(partial, dir);
	} catch (err) {
		await rm(partial, { recursive: true, force: true });
		throw err;
	}
}

const inFlight = new Map<string, Promise<Checkout>>();

/** Checks the MR out (or refreshes its checkout); concurrent calls for one MR share the same work. */
export function ensureCheckout(ref: MrRef, progress: Progress = () => {}, opts: CheckoutOptions = {}): Promise<Checkout> {
	const key = `${ref.host}/${ref.project}!${ref.iid}`;
	const running = inFlight.get(key);
	if (running) return running;
	const work = doCheckout(ref, progress, opts.fetch ?? true).finally(() => inFlight.delete(key));
	inFlight.set(key, work);
	return work;
}

async function doCheckout(ref: MrRef, progress: Progress, fetch: boolean): Promise<Checkout> {
	progress(`Looking up ${ref.project}!${ref.iid}`, "lookup");
	const [project, mr] = await Promise.all([
		api<Project>(`projects/${enc(ref.project)}`),
		api<Mr>(`projects/${enc(ref.project)}/merge_requests/${ref.iid}`),
	]);
	const dir = await dirFor(project, ref.iid);
	const branch = `mr-${ref.iid}`;
	const mrRef = mrRefName(ref.iid);
	const meta = { dir, branch, targetBranch: mr.target_branch, author: mr.author.username, title: mr.title, reference: mr.references.full };
	const done = async (repo: string | null, action: Checkout["action"]): Promise<Checkout> => ({
		...meta,
		repo,
		action,
		sha: await git(dir, ["rev-parse", "HEAD"]),
	});
	const dirty = async () => (await git(dir, ["status", "--porcelain"])) !== "";

	// A full clone from before worktrees: refreshed in place, as it always was.
	const dotGit = join(dir, ".git");
	if (existsSync(dotGit) && statSync(dotGit).isDirectory()) {
		if (!fetch) return done(null, "reused");
		progress(`Fetching ${mr.references.full} into ${dir}`, "checkout");
		await git(dir, ["fetch", "--prune", "origin"]);
		await git(dir, ["fetch", "origin", `+refs/merge-requests/${ref.iid}/head:${mrRef}`]);
		if (await dirty()) return done(null, "kept-dirty");
		await git(dir, ["checkout", "-q", "-B", branch, mrRef]);
		return done(null, "updated");
	}

	const repo = repoFor(ref, project);
	if (!fetch && existsSync(dotGit) && (await usable(dir))) return done(repo, "reused");

	try {
		return await checkoutWorktree();
	} catch (err) {
		// A worktree that exists and opens is the user's checkout: report the failure rather than replace it.
		if (existsSync(dir) && (await usable(dir))) throw err;
		const why = err instanceof Error ? err.message : String(err);
		progress(`The shared clone of ${project.path_with_namespace} failed (${why}); full clone into ${dir} instead`, "checkout");
		if (existsSync(dir)) await setAside(dir, existsSync(dotGit) ? "broken" : "stray", progress);
		await cloneFull(dir, project.ssh_url_to_repo, ref.iid, branch);
		return done(null, "fallback-clone");
	}

	async function checkoutWorktree(): Promise<Checkout> {
		await mkdir(REPOS_ROOT, { recursive: true });
		return withLock(
			`${repo}.lock`,
			() => progress(`Waiting for another checkout of ${project.path_with_namespace} to finish`, "checkout"),
			async () => {
				let cloned = false;
				if (!existsSync(join(repo, "HEAD"))) {
					progress(`Cloning ${project.path_with_namespace} into ${repo} (first MR of this project; later MRs reuse it)`, "checkout");
					await cloneRepo(repo, project.ssh_url_to_repo);
					cloned = true;
				} else {
					progress(`Fetching ${project.path_with_namespace} into ${repo}`, "checkout");
					await git(repo, ["fetch", "-q", "--prune", "origin"], LONG_MS);
				}
				await git(repo, ["fetch", "-q", "origin", `+refs/merge-requests/${ref.iid}/head:${mrRef}`]);
	
				if (existsSync(dir)) {
					if (existsSync(dotGit) && (await usable(dir))) {
						if (await dirty()) return done(repo, "kept-dirty");
						progress(`Moving ${dir} to the head of ${mr.references.full}`, "checkout");
						await git(dir, ["checkout", "-q", "-B", branch, mrRef]);
						return done(repo, "updated");
					}
					// Not a checkout git can open (its repository was deleted, or a stray directory): keep its files.
					await setAside(dir, existsSync(dotGit) ? "broken" : "stray", progress);
				}
	
				progress(`Adding a worktree for ${mr.references.full} at ${dir}`, "checkout");
				// Forget worktrees whose directories were deleted, so their mr-<iid> branches can be checked out again.
				await git(repo, ["worktree", "prune"]);
				// Added in a temporary directory and moved in place when complete, so a failed checkout never looks
				// reusable. It keeps the final basename, because git names the worktree's entry after it.
				const staging = join(REVIEWS_ROOT, `.partial-${process.pid}`);
				const partial = join(staging, basename(dir));
				await rm(staging, { recursive: true, force: true });
				await mkdir(staging);
				try {
					await git(repo, ["worktree", "add", "-q", "-f", "--no-track", "-B", branch, partial, mrRef]);
					await git(repo, ["worktree", "move", partial, dir]);
				} catch (err) {
					await run("git", ["-C", repo, "worktree", "remove", "--force", partial]);
					await run("git", ["-C", repo, "worktree", "prune"]);
					throw err;
				} finally {
					await rm(staging, { recursive: true, force: true });
				}
				return done(repo, cloned ? "cloned" : "added");
			},
		);
	}
}
