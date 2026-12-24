import type { SourcePlatform } from "@prisma/client";

/**
 * Thrown when a URL points to a post that the platform itself reports as
 * unavailable because of the poster's circumstances — deleted, a suspended or
 * removed account, a rules violation, or a private / protected account. These
 * return only placeholder metadata, so fetching would otherwise overwrite the
 * stored post with an empty shell. We stop before returning and surface the
 * reason. Paywalled / members-only, age- and region-restricted content is
 * intentionally NOT treated as unavailable.
 */
export class PostUnavailableError extends Error {
  /** False when the page was only a generic wall, which a live post can hit. */
  readonly certain: boolean;

  constructor(message: string) {
    super(message);
    this.name = "PostUnavailableError";
    this.certain = message !== UNAVAILABLE_MESSAGES.unavailable;
  }
}

/**
 * Thrown for a transient failure to fetch metadata (network error, timeout,
 * rate limit, an unreadable page). Distinct from {@link PostUnavailableError}:
 * the post may well be fine, so the user is asked to try again later.
 */
export class MetadataFetchError extends Error {
  constructor(
    message = "情報を取得できませんでした。しばらくしてから再度お試しください。",
  ) {
    super(message);
    this.name = "MetadataFetchError";
  }
}

// Unified, platform-agnostic messages keyed by cause.
export const UNAVAILABLE_MESSAGES = {
  deleted: "この投稿は削除されたか、存在しないため取得できませんでした。",
  suspended: "このアカウントは凍結されているため、投稿を取得できませんでした。",
  rules: "この投稿はルール違反により削除されているため、取得できませんでした。",
  private: "この投稿は非公開のため、取得できませんでした。",
  accountGone: "この投稿のアカウントは存在しないため、取得できませんでした。",
  // Used where the page only shows a generic "unavailable" / login wall and the
  // exact cause (deleted vs. private vs. removed) cannot be told apart.
  unavailable:
    "この投稿は取得できませんでした（削除・非公開・存在しない等の可能性があります）。",
} as const;

type Pattern = { test: RegExp; message: string };

// X states each have a distinct placeholder, so we can name the exact cause.
const X_PATTERNS: Pattern[] = [
  {
    test: /could not be found or may have been deleted|Post Not Found/i,
    message: UNAVAILABLE_MESSAGES.deleted,
  },
  {
    test: /from a suspended account/i,
    message: UNAVAILABLE_MESSAGES.suspended,
  },
  {
    test: /violated the (?:X|Twitter) Rules/i,
    message: UNAVAILABLE_MESSAGES.rules,
  },
  {
    test: /from an account that no longer exists/i,
    message: UNAVAILABLE_MESSAGES.accountGone,
  },
  {
    test: /deleted by (?:the )?(?:post|Tweet) author/i,
    message: UNAVAILABLE_MESSAGES.deleted,
  },
  {
    test: /(?:post|Tweet) is unavailable/i,
    message: UNAVAILABLE_MESSAGES.deleted,
  },
  {
    test: /limits who can (?:view|reply)|protected (?:account|Tweets)|account owner limits/i,
    message: UNAVAILABLE_MESSAGES.private,
  },
];

// TikTok / Threads / Instagram return a generic landing or login wall with no
// real content for removed, private or missing posts; the exact cause cannot be
// told apart, so they map to the combined message. Instagram's patterns are
// provisional (verified examples were not available).
const TIKTOK_PATTERNS: Pattern[] = [
  {
    test: /Visit TikTok to discover videos/i,
    message: UNAVAILABLE_MESSAGES.unavailable,
  },
];
const THREADS_PATTERNS: Pattern[] = [
  {
    test: /Threads\s*[•·]\s*Log in|Join Threads[\s\S]*Log in/i,
    message: UNAVAILABLE_MESSAGES.unavailable,
  },
];
const INSTAGRAM_PATTERNS: Pattern[] = [
  {
    test: /Sorry, this page ?isn.?t available|ページはご利用いただけません|該当ページを表示できません/i,
    message: UNAVAILABLE_MESSAGES.unavailable,
  },
];

function match(patterns: Pattern[], haystack: string): string | undefined {
  for (const { test, message } of patterns) {
    if (test.test(haystack)) return message;
  }
  return undefined;
}

/**
 * Detect an unavailable post from the scraped page title / description for the
 * platforms whose unavailable state surfaces as placeholder page metadata. Pass
 * the raw og/twitter values (not cleaned) so login-wall copy is still visible.
 * A live post's metadata is the author's own content and will not match.
 */
export function detectUnavailableFromMeta(
  platform: SourcePlatform,
  title: string | undefined,
  description: string | undefined,
): string | undefined {
  const haystack = `${title ?? ""}\n${description ?? ""}`.trim();
  if (!haystack) return undefined;
  switch (platform) {
    case "X":
      return match(X_PATTERNS, haystack);
    case "TIKTOK":
      return match(TIKTOK_PATTERNS, haystack);
    case "THREADS":
      return match(THREADS_PATTERNS, haystack);
    case "INSTAGRAM":
      return match(INSTAGRAM_PATTERNS, haystack);
    default:
      return undefined;
  }
}

/**
 * Some platforms signal a removed / missing post purely via an HTTP 404 on the
 * page fetch (the body carries only generic site metadata, not a usable error).
 */
export function unavailableFromStatus(
  platform: SourcePlatform,
  status: number,
): string | undefined {
  if (status !== 404) return undefined;
  switch (platform) {
    case "NOTE":
    case "SUBSTACK":
      return UNAVAILABLE_MESSAGES.deleted;
    case "PINTEREST":
      // Provisional: a real deleted-pin example was not available to verify.
      return UNAVAILABLE_MESSAGES.unavailable;
    default:
      return undefined;
  }
}

/**
 * YouTube exposes a structured `playabilityStatus` in the watch page. ERROR and
 * (for private videos) LOGIN_REQUIRED mean the video is gone or private. Age-
 * and region-restricted videos are an access restriction, not a poster
 * circumstance, so they are left alone.
 */
export function detectYouTubeUnavailable(html: string): string | undefined {
  if (!html) return undefined;
  const status = html.match(
    /"playabilityStatus"\s*:\s*\{\s*"status"\s*:\s*"([A-Z_]+)"/,
  )?.[1];
  if (status !== "ERROR" && status !== "LOGIN_REQUIRED") return undefined;
  const reason =
    html.match(
      /"playabilityStatus"\s*:\s*\{[\s\S]{0,800}?"reason"\s*:\s*"([^"]{1,200})"/,
    )?.[1] ?? "";

  if (/private|非公開/i.test(reason)) return UNAVAILABLE_MESSAGES.private;
  // LOGIN_REQUIRED without a "private" reason is an age / sign-in wall.
  if (status === "LOGIN_REQUIRED") return undefined;
  if (
    /terminated|account (?:has been )?(?:closed|terminated)|アカウント.*(?:解約|削除|停止)/i.test(
      reason,
    )
  ) {
    return UNAVAILABLE_MESSAGES.accountGone;
  }
  if (/removed|violat|guidelines|community|規約|ポリシー|ガイドライン/i.test(reason)) {
    return UNAVAILABLE_MESSAGES.rules;
  }
  return UNAVAILABLE_MESSAGES.deleted;
}
