import { cookies } from "next/headers";

const COOKIE = "cr_portal";

/** The logged-in customer id, or null. */
export function sessionUser(): string | null {
  return cookies().get(COOKIE)?.value ?? null;
}

export function setSessionCookie(res: { cookies: { set: (n: string, v: string, o?: object) => void } }, userId: string) {
  res.cookies.set(COOKIE, userId, {
    httpOnly: true, sameSite: "lax", path: "/", maxAge: 60 * 60 * 24 * 7,
  });
}

export function clearSessionCookie(res: { cookies: { set: (n: string, v: string, o?: object) => void } }) {
  res.cookies.set(COOKIE, "", { httpOnly: true, path: "/", maxAge: 0 });
}

export const SESSION_COOKIE = COOKIE;
