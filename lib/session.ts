// A small file per checkout, under /tmp/reviews/.sessions, that says which omp process holds a live
// Plannotator review of it and at what URL. The omp that opens the review writes it; the omp that
// launched that session in tmux waits for it, so every entry point can report the review page's URL.
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { alive, REVIEWS_ROOT } from "./checkout.ts";

export type SessionState = { pid: number; at: number; url?: string; sessionId?: string; error?: string };

const POLL_MS = 500;
const fileFor = (dir: string) => join(REVIEWS_ROOT, ".sessions", `${basename(dir)}.json`);

/** Records this process's review of `dir`: its page URL, or why it could not open. */
export async function writeSession(dir: string, state: Omit<SessionState, "pid" | "at">) {
	const file = fileFor(dir);
	await mkdir(join(REVIEWS_ROOT, ".sessions"), { recursive: true });
	await writeFile(`${file}.${process.pid}`, JSON.stringify({ ...state, pid: process.pid, at: Date.now() }));
	await rename(`${file}.${process.pid}`, file);
}

async function readSession(dir: string): Promise<SessionState | undefined> {
	try {
		return JSON.parse(await readFile(fileFor(dir), "utf8")) as SessionState;
	} catch {
		return undefined;
	}
}

/** Drops the record once this process's review of `dir` is over. Another process's record is left alone. */
export async function clearSession(dir: string) {
	if ((await readSession(dir))?.pid === process.pid) await rm(fileFor(dir), { force: true });
}

/** The review of `dir` that is still open in a running omp, if any. */
export async function liveSession(dir: string): Promise<SessionState | undefined> {
	const state = await readSession(dir);
	return state?.url && alive(state.pid) ? state : undefined;
}

/** Waits for a record written at or after `since`; undefined after `timeoutMs`. */
export async function waitForSession(dir: string, since: number, timeoutMs: number): Promise<SessionState | undefined> {
	for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(POLL_MS)) {
		const state = await readSession(dir);
		if (state && state.at >= since) return state;
	}
	return undefined;
}
