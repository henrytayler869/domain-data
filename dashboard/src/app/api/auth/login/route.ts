import { NextRequest, NextResponse } from "next/server";
import { checkCredentials, makeSessionToken, SESSION_COOKIE } from "@/lib/auth";
import { clientKey, lockedSeconds, recordFail, clearFails } from "@/lib/login-limit";

function lockedResponse(seconds: number) {
  return NextResponse.json(
    { error: `Nhập sai quá nhiều lần. Thử lại sau ${Math.ceil(seconds / 60)} phút.` },
    { status: 429, headers: { "Retry-After": String(seconds) } }
  );
}

export async function POST(request: NextRequest) {
  try {
    const { username, password } = await request.json() as { username: string; password: string };
    if (!username || !password) {
      return NextResponse.json({ error: "Thiếu username hoặc password" }, { status: 400 });
    }
    // Đang khoá thì từ chối trước khi so mật khẩu — kể cả mật khẩu đúng.
    const key = clientKey(request.headers);
    const locked = lockedSeconds(key);
    if (locked > 0) return lockedResponse(locked);

    if (!checkCredentials(username, password)) {
      const left = recordFail(key);
      if (left === 0) return lockedResponse(lockedSeconds(key));
      return NextResponse.json({ error: `Sai username hoặc password (còn ${left} lần thử)` }, { status: 401 });
    }
    clearFails(key);
    const token = await makeSessionToken(username);
    const res = NextResponse.json({ ok: true });
    res.cookies.set(SESSION_COOKIE, token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60 * 24 * 30, // 30 days
    });
    return res;
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Unknown error" },
      { status: 500 }
    );
  }
}
