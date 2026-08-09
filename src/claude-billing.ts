import type { AppConfig } from "./config-store.js";

export type ClaudeCredentialStatus = {
  provider: "cursor" | "claude";
  claudeBareMode: boolean;
  hasAnthropicApiKey: boolean;
  hasAnthropicAdminKey: boolean;
  notes: Array<string>;
};

export type ClaudeUsageSnapshot = {
  fetchedAt: string | null;
  windowDays: number;
  // Anthropic Admin API does not provide remaining credit balance programmatically.
  // We show consumed spend instead.
  creditsRemainingUsd: number | null;
  consumedUsd: number | null;
  consumedUsdByCostType?: Record<string, number>;
  error: string | null;
};

export type ClaudeStatusResponse = ClaudeCredentialStatus & {
  usage: ClaudeUsageSnapshot;
};

const BILLING_CACHE_TTL_MS = 2 * 60 * 1000; // 2 minutes
let cached: { at: number; value: ClaudeStatusResponse } | null = null;

function toUsdFromCents(amountInLowestUnits: string): number | null {
  const n = Number(amountInLowestUnits);
  if (!Number.isFinite(n)) return null;
  // Anthropic returns USD in lowest currency units (cents).
  return n / 100;
}

function nowIso(): string {
  return new Date().toISOString();
}

function startEndForWindowDays(windowDays: number): { start: Date; end: Date } {
  const end = new Date();
  // Use "now" as end to match bucket boundaries loosely; cost report will snap.
  const start = new Date(end.getTime() - windowDays * 24 * 60 * 60 * 1000);
  return { start, end };
}

async function fetchClaudeCostReport(
  adminKey: string,
  windowDays: number,
): Promise<ClaudeUsageSnapshot> {
  const { start, end } = startEndForWindowDays(windowDays);

  const url = new URL("https://api.anthropic.com/v1/organizations/cost_report");
  url.searchParams.set("starting_at", start.toISOString());
  url.searchParams.set("ending_at", end.toISOString());
  url.searchParams.set("bucket_width", "1d");
  // Daily buckets for ~30 days fits within the documented limits.
  url.searchParams.set("limit", String(windowDays + 2));
  // No group_by => results already include cost_type descriptors (and/or description).

  const response = await fetch(url, {
    method: "GET",
    headers: {
      "anthropic-version": "2023-06-01",
      "x-api-key": adminKey,
      "content-type": "application/json",
      "User-Agent": "github-issue-bot/1.0",
    },
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `Anthropic cost_report failed: ${response.status} ${response.statusText}${
        body ? `: ${body}` : ""
      }`,
    );
  }

  const data = (await response.json()) as {
    data: Array<{
      results?: Array<{
        amount?: string;
        cost_type?: string | null;
      }>;
    }>;
  };

  let consumedUsd: number = 0;
  const byCostType: Record<string, number> = {};

  for (const bucket of data.data ?? []) {
    for (const item of bucket.results ?? []) {
      if (!item.amount) continue;
      const usd = toUsdFromCents(item.amount);
      if (usd === null) continue;
      consumedUsd += usd;

      const key = item.cost_type ?? "unknown";
      byCostType[key] = (byCostType[key] ?? 0) + usd;
    }
  }

  return {
    fetchedAt: nowIso(),
    windowDays,
    creditsRemainingUsd: null,
    consumedUsd,
    consumedUsdByCostType: byCostType,
    error: null,
  };
}

export async function getClaudeStatus(config: AppConfig): Promise<ClaudeStatusResponse> {
  if (cached && Date.now() - cached.at < BILLING_CACHE_TTL_MS) {
    return cached.value;
  }

  const anthropicApiKey = process.env.ANTHROPIC_API_KEY?.trim() ?? "";
  const anthropicAdminKey = process.env.ANTHROPIC_ADMIN_KEY?.trim() ?? "";

  const credentialStatus: ClaudeCredentialStatus = {
    provider: config.llmProvider,
    claudeBareMode: config.claudeBareMode,
    hasAnthropicApiKey: Boolean(anthropicApiKey),
    hasAnthropicAdminKey: Boolean(anthropicAdminKey),
    notes: [],
  };

  if (config.llmProvider !== "claude") {
    credentialStatus.notes.push("Claude provider is not active (LLM_PROVIDER!=claude).");
  }

  if (config.claudeBareMode && !credentialStatus.hasAnthropicApiKey) {
    credentialStatus.notes.push(
      "CLAUDE_BARE_MODE is true, but ANTHROPIC_API_KEY is not set. Claude runs will likely fail auth.",
    );
  }

  if (!credentialStatus.hasAnthropicAdminKey) {
    credentialStatus.notes.push(
      "To fetch usage cost breakdowns, set ANTHROPIC_ADMIN_KEY (Admin API key). Remaining credits aren’t available via API.",
    );
  } else if (!anthropicAdminKey.startsWith("sk-ant-admin")) {
    credentialStatus.notes.push(
      "ANTHROPIC_ADMIN_KEY is set, but it does not look like an Admin API key (expected prefix sk-ant-admin). Create one under Claude Console → Settings → Admin API keys.",
    );
  }

  let usage: ClaudeUsageSnapshot;
  if (!credentialStatus.hasAnthropicAdminKey) {
    usage = {
      fetchedAt: null,
      windowDays: 30,
      creditsRemainingUsd: null,
      consumedUsd: null,
      error: null,
    };
  } else {
    try {
      usage = await fetchClaudeCostReport(anthropicAdminKey, 30);
    } catch (error) {
      usage = {
        fetchedAt: null,
        windowDays: 30,
        creditsRemainingUsd: null,
        consumedUsd: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  const value: ClaudeStatusResponse = {
    ...credentialStatus,
    usage,
  };

  cached = { at: Date.now(), value };
  return value;
}

