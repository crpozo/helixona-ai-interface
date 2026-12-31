import { describe, expect, it } from "vitest";
import { CognitoPasswordAuth, mapCognitoError, totpCode, totpMatches } from "../src/auth/password.js";

// RFC 6238's SHA-1 test key ("12345678901234567890") in base32.
const KEY = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

describe("Authenticator codes", () => {
  it("computes the standard time-based code and tolerates a phone clock a little off", () => {
    // RFC 6238 vectors (8 digits there; the app shows the last 6).
    expect(totpCode(KEY, 59_000)).toBe("287082");
    expect(totpCode(KEY, 1_111_111_109_000)).toBe("081804");
    expect(totpCode(KEY, 1_234_567_890_000)).toBe("005924");
    // Grouped or lower-case keys, as a person might paste them, are the same key.
    expect(totpCode("gezd gnbv gy3t qojq gezd gnbv gy3t qojq", 59_000)).toBe("287082");
    const now = 1_234_567_890_000;
    expect(totpMatches(KEY, "005924", now)).toBe(true);
    expect(totpMatches(KEY, "005924", now + 80_000)).toBe(true); // 80 s late
    expect(totpMatches(KEY, "005924", now + 10 * 60_000)).toBe(false);
    expect(totpMatches(KEY, "123456", now)).toBe(false);
  });

  it("a wrong first code is refused before the directory is asked, so the same QR code stays valid", async () => {
    const auth = new CognitoPasswordAuth({ region: "us-east-1", userPoolId: "us-east-1_test", clientId: "client", clientSecret: "secret" });
    let calls = 0;
    (auth as unknown as { client: { send: () => Promise<never> } }).client = { send: async () => { calls++; throw Object.assign(new Error("x"), { name: "NotAuthorizedException", message: "Invalid session for the user, session can only be used once." }); } };
    const wrong = totpCode(KEY, Date.now() + 3_600_000);
    await expect(auth.respond("a@clinic.test", "session", "MFA_SETUP", { code: wrong, secret: KEY })).rejects.toMatchObject({ code: "invalid_code" });
    expect(calls).toBe(0);
    // The right code goes on to the directory (which here answers that the session is spent).
    await expect(auth.respond("a@clinic.test", "session", "MFA_SETUP", { code: totpCode(KEY, Date.now()), secret: KEY })).rejects.toMatchObject({ code: "session_expired" });
    expect(calls).toBe(1);
  });

  it("a reused password is said plainly; an unknown directory error carries its name, never its text", () => {
    expect(mapCognitoError(Object.assign(new Error("detail"), { name: "PasswordHistoryPolicyViolationException" }))).toMatchObject({ code: "password_reused", status: 400 });
    const unknown = mapCognitoError(Object.assign(new Error("secret detail"), { name: "SomethingNewException" }));
    expect(unknown).toMatchObject({ code: "auth_unavailable", cause: "SomethingNewException" });
    expect(unknown.message).toContain("SomethingNewException");
    expect(unknown.message).not.toContain("secret detail");
  });
});
