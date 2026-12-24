import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { isAdminEmail } from "@/lib/admin";
import { sendAdminEmail } from "@/lib/email";
import { apiError } from "@/lib/http";
import {
  checkSnsHealth,
  formatHealthReport,
  shouldNotify,
} from "@/lib/sns-health";
import { ensureSystemCa } from "@/lib/system-ca";
import { getOptionalCurrentUser } from "@/lib/user";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Daily check that every supported platform can still be fetched. Vercel Cron
 * calls it with CRON_SECRET and it mails the operator when something is wrong.
 * A signed-in admin can open it in the browser; that only shows the report,
 * unless `?mail=1` is added to test the mail.
 */
export async function GET(request: NextRequest) {
  try {
    const isCron = hasCronSecret(request);
    if (!isCron) {
      const user = await getOptionalCurrentUser();
      if (!isAdminEmail(user?.email)) {
        return NextResponse.json({ error: "権限がありません。" }, { status: 403 });
      }
    }

    ensureSystemCa();
    const health = await checkSnsHealth();
    const { subject, text } = formatHealthReport(health);
    console.log(
      "SNS health:",
      health.map((h) => `${h.platform}=${h.status}`).join(" "),
    );

    let mailStatus = "メール: 送信なし";
    let mailFailed = false;
    if (
      isCron
        ? shouldNotify(health)
        : request.nextUrl.searchParams.get("mail") === "1"
    ) {
      mailFailed = !(await sendAdminEmail(subject, text));
      mailStatus = mailFailed ? "メール: 送信失敗" : "メール: 送信しました";
    }

    return new NextResponse(`${subject}\n\n${text}\n\n${mailStatus}\n`, {
      status: mailFailed ? 500 : 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return apiError(error);
  }
}

function hasCronSecret(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const actual = Buffer.from(request.headers.get("authorization") ?? "");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
