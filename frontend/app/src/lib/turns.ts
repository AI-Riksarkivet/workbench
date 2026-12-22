/** Work taken in turns: the function answered runs what it is given at once while fewer than `limit` are running, and
 *  otherwise when one of them ends, in the order asked. */
export function turns(limit: number): <T>(work: () => Promise<T>) => Promise<T> {
	let running = 0;
	const waiting: (() => void)[] = [];
	const done = (): void => {
		running -= 1;
		waiting.shift()?.();
	};
	return <T>(work: () => Promise<T>): Promise<T> => {
		const run = (): Promise<T> => {
			running += 1;
			return work().finally(done);
		};
		if (running < limit) return run();
		return new Promise<T>((resolve, reject) => {
			waiting.push(() => void run().then(resolve, reject));
		});
	};
}
