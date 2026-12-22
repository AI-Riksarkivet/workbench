/**
 * Every date and time the app shows, in one locale: day first (`dd/mm/yyyy`, 24-hour times), the way the date range
 * picker asks for them, so a date reads the same where it is typed and where it is listed. The person's browser locale
 * is not used: a page that lists "12/3/2026" beside a field asking dd/mm/yyyy says two different days.
 */
export const DATE_LOCALE = 'en-GB';

/** A day: "03/12/2026". */
export function formatDay(iso: string | number | Date): string {
	return new Date(iso).toLocaleDateString(DATE_LOCALE);
}

/** A day and its time: "03/12/2026, 14:25". */
export function formatDateTime(iso: string | number | Date): string {
	return new Date(iso).toLocaleString(DATE_LOCALE, { dateStyle: 'short', timeStyle: 'short' });
}

/** A day in words and its time, for a moment read as a sentence: "3 December 2026, 14:25". */
export function formatMoment(iso: string | number | Date): string {
	return new Date(iso)
		.toLocaleString(DATE_LOCALE, { dateStyle: 'long', timeStyle: 'short' })
		.replace(' at ', ', ');
}

/** A time of day: "14:25". */
export function formatTime(iso: string | number | Date): string {
	return new Date(iso).toLocaleTimeString(DATE_LOCALE, { timeStyle: 'short' });
}

/** A day named in words, for a heading over a day's entries: "Thursday 3 Dec". */
export function formatDayHeading(iso: string | number | Date): string {
	return new Date(iso).toLocaleDateString(DATE_LOCALE, {
		weekday: 'long',
		month: 'short',
		day: 'numeric',
	});
}
