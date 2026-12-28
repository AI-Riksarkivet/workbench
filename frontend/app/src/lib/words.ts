/** Words made of what a dataset and its services give: a column's name as a label, a reason as a sentence, a count. */

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** A column's name as a label, in sentence case, without the `id` that marks a key: `doc_id` is "Doc" and `page_no`
 *  "Page no". */
export function humanize(column: string): string {
	const parts = column.split(/[_\s]+/).filter((part) => part && part.toLowerCase() !== 'id');
	return capital(parts.length > 0 ? parts.join(' ') : column);
}

/** A reason a service gives as a clause ("the start, the column at, is not in …"), as a sentence. */
export const asSentence = (why: string): string => `${capital(why)}.`;

/** What an item without media says where its body text is left out, by the reason. */
export const noText = (why: string): string => `These items have no text to label: ${why}.`;

/** `n` things, the noun agreeing with the number: "1 row", "12,430 rows". */
export function counted(n: number, one: string, other = `${one}s`): string {
	return `${n.toLocaleString()} ${n === 1 ? one : other}`;
}
