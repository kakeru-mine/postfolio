import type { SourcePlatform } from "@prisma/client";
import {
  fetchUrlMetadataWithFallback,
  isXGeneratedImage,
} from "@/lib/metadata";
import { platformLabel } from "@/lib/platform";
import { PostUnavailableError } from "@/lib/post-unavailable";

// Long-lived public posts, at least two per platform so that one being deleted is not
// mistaken for the platform breaking. `author` guards against garbled parsing.
const LIVE_POSTS: Array<{
  platform: SourcePlatform;
  url: string;
  author: RegExp;
}> = [
  { platform: "X", url: "https://x.com/jack/status/20", author: /^jack\b/ },
  {
    platform: "X",
    url: "https://x.com/Interior/status/463440424141459456",
    author: /^U\.S\. Department of the Interior/,
  },
  {
    // Video posts get their thumbnail a different way from photo posts.
    platform: "X",
    url: "https://x.com/SpaceX/status/1732824684683784516",
    author: /^SpaceX/,
  },
  {
    platform: "INSTAGRAM",
    url: "https://www.instagram.com/p/DfahZrMjAqq/",
    author: /nasa/i,
  },
  {
    platform: "INSTAGRAM",
    url: "https://www.instagram.com/p/DfSi56IFwZK/",
    author: /nasa/i,
  },
  {
    platform: "THREADS",
    url: "https://www.threads.com/@natgeo/post/Df2avErDTot",
    author: /^National Geographic/,
  },
  {
    platform: "THREADS",
    url: "https://www.threads.com/@natgeo/post/Dfzi22JJSYp",
    author: /^National Geographic/,
  },
  {
    platform: "YOUTUBE",
    url: "https://www.youtube.com/watch?v=jNQXAC9IVRw",
    author: /^jawed$/,
  },
  {
    platform: "YOUTUBE",
    url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    author: /^Rick Astley$/,
  },
  {
    platform: "TIKTOK",
    url: "https://www.tiktok.com/@scout2015/video/6718335390845095173",
    author: /^Scout, Suki/,
  },
  {
    platform: "TIKTOK",
    url: "https://www.tiktok.com/@tiktok/video/7106594312292453675",
    author: /^TikTok$/,
  },
  {
    platform: "NOTE",
    url: "https://note.com/info/n/nea1b96233fbf",
    author: /note/,
  },
  {
    platform: "NOTE",
    url: "https://note.com/info/n/n998f47cf15af",
    author: /note/,
  },
  {
    platform: "SUBSTACK",
    url: "https://heathercoxrichardson.substack.com/p/november-5-2019",
    author: /Heather Cox Richardson/,
  },
  {
    platform: "SUBSTACK",
    url: "https://robertreich.substack.com/p/welcome-to-my-newsletter",
    author: /Robert Reich/,
  },
  {
    platform: "BLUESKY",
    url: "https://bsky.app/profile/bsky.app/post/3n2opitxdyc2j",
    author: /@bsky\.app/,
  },
  {
    platform: "BLUESKY",
    url: "https://bsky.app/profile/bsky.app/post/3n2m24be4e223",
    author: /@bsky\.app/,
  },
  {
    platform: "PINTEREST",
    url: "https://www.pinterest.com/pin/424605071146468183/",
    author: /./,
  },
  {
    platform: "PINTEREST",
    url: "https://www.pinterest.com/pin/424605071146468179/",
    author: /./,
  },
];

// Posts that do not exist, on the platforms that say so unambiguously.
const MISSING_POSTS: Array<{ platform: SourcePlatform; url: string }> = [
  { platform: "X", url: "https://x.com/jack/status/1" },
  { platform: "YOUTUBE", url: "https://www.youtube.com/watch?v=AAAAAAAAAAA" },
  { platform: "NOTE", url: "https://note.com/info/n/n0000000000aa" },
  {
    platform: "SUBSTACK",
    url: "https://robertreich.substack.com/p/this-post-does-not-exist-000zzz",
  },
  {
    platform: "BLUESKY",
    url: "https://bsky.app/profile/bsky.app/post/aaaaaaaaaaaaa",
  },
];

// Two rounds plus the pause and the email must fit the route's 60s limit.
const CHECK_TIMEOUT_MS = 16_000;
const IMAGE_TIMEOUT_MS = 5_000;
const RETRY_DELAY_MS = 6_000;

type PostCheck = {
  platform: SourcePlatform;
  url: string;
  problem?: string;
  usedFallback?: boolean;
  /** The platform says the post is gone, so the sample itself is suspect. */
  gone?: boolean;
};

export type PlatformStatus =
  | "ok"
  // Working, but only through an automatic fallback.
  | "fallback"
  // A sample post was deleted while the others still work.
  | "sample"
  | "broken";

export type PlatformHealth = {
  platform: SourcePlatform;
  status: PlatformStatus;
  problems: string[];
};

export async function checkSnsHealth(): Promise<PlatformHealth[]> {
  const checks = [
    ...LIVE_POSTS.map((post) => () => checkLivePost(post)),
    ...MISSING_POSTS.map((post) => () => checkMissingPost(post)),
  ];
  const results = await Promise.all(checks.map((check) => check()));

  // A one-off timeout or rate limit should not raise an alarm.
  if (results.some((result) => result.problem)) {
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    await Promise.all(
      results.map(async (result, index) => {
        if (result.problem) results[index] = await checks[index]();
      }),
    );
  }

  const platforms = [...new Set(LIVE_POSTS.map((post) => post.platform))];
  return platforms.map((platform) =>
    summarizePlatform(
      platform,
      results.slice(0, LIVE_POSTS.length).filter((r) => r.platform === platform),
      results.slice(LIVE_POSTS.length).filter((r) => r.platform === platform),
    ),
  );
}

function summarizePlatform(
  platform: SourcePlatform,
  live: PostCheck[],
  missing: PostCheck[],
): PlatformHealth {
  const failedLive = live.filter((check) => check.problem);
  const failedMissing = missing.filter((check) => check.problem);
  const problems = [...failedLive, ...failedMissing].map(
    (check) => `${check.problem}\n    ${check.url}`,
  );

  if (
    failedLive.length === live.length ||
    failedLive.some((check) => !check.gone) ||
    failedMissing.length > 0
  ) {
    return { platform, status: "broken", problems };
  }
  if (live.some((check) => check.usedFallback)) {
    return { platform, status: "fallback", problems };
  }
  return { platform, status: failedLive.length ? "sample" : "ok", problems };
}

async function checkLivePost({
  platform,
  url,
  author,
}: (typeof LIVE_POSTS)[number]): Promise<PostCheck> {
  try {
    const { metadata, usedFallback } = await withTimeout(
      fetchUrlMetadataWithFallback(url),
    );
    const problems: string[] = [];
    if (metadata.sourcePlatform !== platform) problems.push("SNSの判別が誤り");
    if (!metadata.title) problems.push("タイトルなし");
    // TikTok no longer exposes captions, so a missing one is expected there.
    if (platform !== "TIKTOK" && !metadata.description) {
      problems.push("本文なし");
    }
    if (!metadata.thumbnailUrl) problems.push("サムネイルなし");
    else if (!usedFallback && isXGeneratedImage(metadata.thumbnailUrl)) {
      problems.push("サムネイルが不安定なURL");
    } else if (!(await canLoadImage(metadata.thumbnailUrl))) {
      problems.push("サムネイル画像を表示できない");
    }
    if (!metadata.authorName) problems.push("投稿者名なし");
    else if (!author.test(metadata.authorName)) {
      problems.push(`投稿者名が想定外「${metadata.authorName.slice(0, 40)}」`);
    }
    return {
      platform,
      url,
      usedFallback,
      problem: problems.length ? problems.join("、") : undefined,
    };
  } catch (error) {
    return {
      platform,
      url,
      problem: `取得失敗: ${errorMessage(error)}`,
      gone: error instanceof PostUnavailableError,
    };
  }
}

async function checkMissingPost({
  platform,
  url,
}: (typeof MISSING_POSTS)[number]): Promise<PostCheck> {
  try {
    await withTimeout(fetchUrlMetadataWithFallback(url));
    return {
      platform,
      url,
      problem: "存在しない投稿なのに、取得できたことになっている",
    };
  } catch (error) {
    if (error instanceof PostUnavailableError) return { platform, url };
    return {
      platform,
      url,
      problem: `存在しない投稿を判別できない: ${errorMessage(error)}`,
    };
  }
}

async function canLoadImage(url: string) {
  try {
    const response = await fetch(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
      },
      cache: "no-store",
      signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
    });
    await response.body?.cancel();
    return (
      response.ok &&
      (response.headers.get("content-type") ?? "").startsWith("image/")
    );
  } catch {
    return false;
  }
}

function withTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("時間内に応答なし")),
      CHECK_TIMEOUT_MS,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Broken or fallback-only platforms are worth a mail every day. A single dead
 * sample post is not, so those are only mentioned on Mondays (Japan time).
 */
export function shouldNotify(health: PlatformHealth[], now = new Date()) {
  if (health.some((h) => h.status === "broken" || h.status === "fallback")) {
    return true;
  }
  const weekday = new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    timeZone: "Asia/Tokyo",
  }).format(now);
  return weekday === "Mon" && health.some((h) => h.status === "sample");
}

const STATUS_LABELS: Record<PlatformStatus, string> = {
  ok: "正常",
  fallback: "自動修復で動作中",
  sample: "確認用の投稿が消えています",
  broken: "故障",
};

export function formatHealthReport(health: PlatformHealth[]) {
  const names = (status: PlatformStatus) =>
    health
      .filter((h) => h.status === status)
      .map((h) => platformLabel(h.platform))
      .join("・");
  const broken = names("broken");
  const fallback = names("fallback");
  const sample = names("sample");

  const subject = broken
    ? `【Postfolio】SNS取得が故障しています（${broken}）`
    : fallback
      ? `【Postfolio】SNS取得を自動修復しました（${fallback}）`
      : sample
        ? `【Postfolio】SNS取得の確認用投稿を見直してください（${sample}）`
        : "【Postfolio】SNS取得は正常です";

  const lines = ["SNS情報の取得を自動確認した結果です。", ""];
  for (const { platform, status, problems } of health) {
    lines.push(`■ ${platformLabel(platform)}: ${STATUS_LABELS[status]}`);
    lines.push(...problems.map((problem) => `  - ${problem}`));
  }
  lines.push("");
  if (broken) {
    lines.push(
      "【故障】自動修復でも直りませんでした。プログラムの修正が必要です。",
      "このメールをそのままClaude Codeに貼り付けると、調査を始められます。",
    );
  }
  if (fallback) {
    lines.push(
      "【自動修復で動作中】いつもの方法で取得できず、予備の方法に切り替えました。",
      "取得は続けられていますが、予備も使えなくなると止まるため、早めの修正をおすすめします。",
    );
  }
  if (sample) {
    lines.push(
      "【確認用の投稿】同じSNSの別の投稿は正常なので、投稿が削除された可能性があります。",
      "src/lib/sns-health.ts の該当URLを差し替えてください。",
    );
  }
  return { subject, text: lines.join("\n").trimEnd() };
}
