/**
 * Whether a process exists, by its pid (pure Node, no pi imports: the peers
 * command line loads it under plain Node through lib/peers/registry.ts).
 */

/** Whether a process with this pid exists (a pid we may not signal, EPERM, runs as another user and still exists). */
export function pidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}
