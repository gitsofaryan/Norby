import { promises as fs } from "node:fs";
import path from "node:path";

/**
 * Durable moderation reports.
 *
 * Redis is the production store: a hash holds the report body and a sorted set
 * indexes reports by creation time. Development keeps a JSON file so the admin
 * page can still review reports without Redis. Tests use process memory.
 *
 * A production process without Redis refuses to accept a report instead of
 * acknowledging a write that would disappear on restart.
 */

export type ReportStatus = "open" | "reviewed" | "dismissed";

export interface UserReport {
  id: string;
  reporter_id: string;
  target_id: string;
  reason: string;
  note: string;
  created_at: number;
  status: ReportStatus;
  reviewed_at?: number;
}

export type ReportRedis = {
  hSet(key: string, field: string, value: string): Promise<number>;
  hGet(key: string, field: string): Promise<string | null>;
  hGetAll(key: string): Promise<Record<string, string>>;
  hmGet(key: string, fields: string[]): Promise<(string | null)[]>;
  zAdd(key: string, member: { score: number; value: string }): Promise<number>;
  zRange(key: string, start: number, stop: number): Promise<string[]>;
};

export const REPORTS_HASH = "norby:reports";
export const REPORTS_INDEX = "norby:report_index";

export class ReportStorageError extends Error {
  constructor(message = "Report storage is unavailable") {
    super(message);
    this.name = "ReportStorageError";
  }
}

const MAX_FALLBACK_REPORTS = 2000;

function fallbackFilePath(): string {
  return (
    process.env.NORBY_REPORT_FILE ||
    path.join(process.cwd(), ".norby", "reports.json")
  );
}

function usesMemoryFallback(): boolean {
  return Boolean(process.env.VITEST) || process.env.NODE_ENV === "test";
}

function assertFallbackAllowed(): void {
  if (process.env.NODE_ENV === "production" && !usesMemoryFallback()) {
    throw new ReportStorageError(
      "Reports require Redis in production; refusing to store them in memory.",
    );
  }
}

function parseReport(raw: string | null): UserReport | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<UserReport>;
    if (
      !parsed ||
      typeof parsed.id !== "string" ||
      typeof parsed.reporter_id !== "string" ||
      typeof parsed.target_id !== "string" ||
      typeof parsed.created_at !== "number"
    ) {
      return null;
    }
    return {
      id: parsed.id,
      reporter_id: parsed.reporter_id,
      target_id: parsed.target_id,
      reason: typeof parsed.reason === "string" ? parsed.reason : "other",
      note: typeof parsed.note === "string" ? parsed.note : "",
      created_at: parsed.created_at,
      status:
        parsed.status === "reviewed" || parsed.status === "dismissed"
          ? parsed.status
          : "open",
      reviewed_at:
        typeof parsed.reviewed_at === "number" ? parsed.reviewed_at : undefined,
    };
  } catch {
    return null;
  }
}

export class ReportStore {
  constructor(private readonly redis: () => ReportRedis | null) {}

  async save(
    report: Omit<UserReport, "status" | "reviewed_at">,
  ): Promise<UserReport> {
    const stored: UserReport = { ...report, status: "open" };
    const client = this.redis();

    if (client) {
      try {
        await client.hSet(REPORTS_HASH, stored.id, JSON.stringify(stored));
        await client.zAdd(REPORTS_INDEX, {
          score: stored.created_at,
          value: stored.id,
        });
        return stored;
      } catch (error) {
        throw new ReportStorageError(
          error instanceof Error ? error.message : undefined,
        );
      }
    }

    assertFallbackAllowed();
    const reports = await this.readFallback();
    reports.push(stored);
    if (reports.length > MAX_FALLBACK_REPORTS) {
      reports.splice(0, reports.length - MAX_FALLBACK_REPORTS);
    }
    await this.writeFallback(reports);
    return stored;
  }

  async list(
    options: { status?: ReportStatus; limit?: number } = {},
  ): Promise<UserReport[]> {
    const limit = Math.max(1, Math.min(500, options.limit ?? 200));
    const client = this.redis();

    if (client) {
      try {
        const ids = await client.zRange(REPORTS_INDEX, 0, -1);
        if (ids.length === 0) return [];
        const newestFirst = ids.slice().reverse();
        const raw = await client.hmGet(REPORTS_HASH, newestFirst);
        return raw
          .map(parseReport)
          .filter((report): report is UserReport => report !== null)
          .filter((report) => !options.status || report.status === options.status)
          .slice(0, limit);
      } catch (error) {
        throw new ReportStorageError(
          error instanceof Error ? error.message : undefined,
        );
      }
    }

    assertFallbackAllowed();
    const reports = await this.readFallback();
    return reports
      .slice()
      .sort((a, b) => b.created_at - a.created_at)
      .filter((report) => !options.status || report.status === options.status)
      .slice(0, limit);
  }

  async update(
    id: string,
    status: Exclude<ReportStatus, "open">,
  ): Promise<UserReport | null> {
    const client = this.redis();

    if (client) {
      try {
        const existing = parseReport(await client.hGet(REPORTS_HASH, id));
        if (!existing) return null;
        const updated: UserReport = {
          ...existing,
          status,
          reviewed_at: Date.now(),
        };
        await client.hSet(REPORTS_HASH, id, JSON.stringify(updated));
        return updated;
      } catch (error) {
        throw new ReportStorageError(
          error instanceof Error ? error.message : undefined,
        );
      }
    }

    assertFallbackAllowed();
    const reports = await this.readFallback();
    const index = reports.findIndex((report) => report.id === id);
    if (index === -1) return null;
    const updated: UserReport = {
      ...reports[index],
      status,
      reviewed_at: Date.now(),
    };
    reports[index] = updated;
    await this.writeFallback(reports);
    return updated;
  }

  private async readFallback(): Promise<UserReport[]> {
    if (usesMemoryFallback()) return memoryReports.slice();

    try {
      const raw = await fs.readFile(fallbackFilePath(), "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed
        .map((entry) =>
          parseReport(typeof entry === "string" ? entry : JSON.stringify(entry)),
        )
        .filter((report): report is UserReport => report !== null);
    } catch {
      return [];
    }
  }

  private async writeFallback(reports: UserReport[]): Promise<void> {
    if (usesMemoryFallback()) {
      memoryReports = reports;
      return;
    }

    const file = fallbackFilePath();
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(temp, JSON.stringify(reports, null, 2), "utf8");
    await fs.rename(temp, file);
  }
}

let memoryReports: UserReport[] = [];
