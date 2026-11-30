/** Pending panel operations in one session. Concurrent refreshes can share a label. */
export class MarketplaceOperations {
	private readonly pending = new Set<{ label: string; marketplace?: string }>();

	get active(): boolean {
		return this.pending.size > 0;
	}

	get labels(): string[] {
		return [...new Set(Array.from(this.pending, (task) => task.label))];
	}

	canRemove(marketplace: string): boolean {
		return !Array.from(this.pending).some((task) => task.marketplace === marketplace);
	}

	async track<T>(label: string, work: Promise<T>, marketplace?: string): Promise<T> {
		const task = { label, marketplace };
		this.pending.add(task);
		try {
			return await work;
		} finally {
			this.pending.delete(task);
		}
	}
}
