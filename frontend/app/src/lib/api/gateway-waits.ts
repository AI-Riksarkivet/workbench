/** The waits before a GET is sent again when nothing of what it asked answered it: its connection was dropped, or the
 *  gateway in front answered in the service's place ({@link gatewayAnswered}), as while a pod is replaced. A second or
 *  two later another pod answers, so the page is never told of it; past these the read fails with what it met. */
export const GATEWAY_WAITS_MS = [500, 1500, 3500] as const;

/** Whether an answer is the gateway's own, no service behind it having answered: a 502, 503 or 504 whose body is not
 *  JSON, since every service answers its failures as `application/problem+json` (`workbench.exceptions`), its own 502 for what
 *  it asked of another included, which stands as the answer. */
export function gatewayAnswered(res: Response): boolean {
	return (
		(res.status === 502 || res.status === 503 || res.status === 504) &&
		!/\bjson\b/.test(res.headers.get('content-type') ?? '')
	);
}
