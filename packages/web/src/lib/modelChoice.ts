/**
 * The model a person last chose, kept in this browser so the next conversation starts on it instead
 * of going back to the catalog's default. One choice per place (the home screen, each project) and the
 * person's latest choice anywhere as the fallback. Only model aliases are stored, per user id.
 */
const KEY = "hx.model";

type Choices = Record<string, string>;

function read(userId: string): Choices {
  try {
    const v = JSON.parse(localStorage.getItem(`${KEY}.${userId}`) ?? "{}") as unknown;
    return v && typeof v === "object" ? (v as Choices) : {};
  } catch {
    return {};
  }
}

/** `place` is a project id, or "home" for conversations outside a project. */
export function rememberModel(userId: string, place: string, alias: string): void {
  try {
    localStorage.setItem(`${KEY}.${userId}`, JSON.stringify({ ...read(userId), [place]: alias, last: alias }));
  } catch {
    /* private window */
  }
}

/** The alias to start on: this place's choice, else the latest one anywhere, when the person may still use it. */
export function rememberedModel(userId: string, place: string, allowed: string[], fallback: string): string {
  const c = read(userId);
  for (const alias of [c[place], c["last"]]) if (alias && allowed.includes(alias)) return alias;
  return allowed.includes(fallback) ? fallback : (allowed[0] ?? fallback);
}
