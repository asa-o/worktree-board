const date = new Intl.DateTimeFormat("ja-JP", { dateStyle: "medium", timeStyle: "long" });
const day = new Intl.DateTimeFormat("ja-JP", { month: "numeric", day: "numeric" });
const time = new Intl.DateTimeFormat("ja-JP", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export function stamp(at: string) { return date.format(new Date(at)); }
export function monthDay(at: string) { return day.format(new Date(at)); }
export function clock(at: string) { return time.format(new Date(at)); }
