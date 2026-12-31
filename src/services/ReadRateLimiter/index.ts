import { getErrorResponse, parseRetryAfterMs } from "@utils/index";

export type ReadRateLimitKey = (url: URL) => string;

export interface IReadOptions {
    background?: boolean;
    /** Keep this object for the lifetime of a background loop. */
    schedule?: object;
}

export class ReadRateLimitError extends Error {
    constructor(
        public readonly group: string,
        public readonly retryAtMs: number,
        public readonly resumeAtMs: number = retryAtMs,
        public readonly fromResponse: boolean = false,
    ) {
        super("Node reads are rate limited");
        this.name = "ReadRateLimitError";
    }
}

interface Pause {
    retryAtMs: number;
    fallbackCount: number;
    recoveryKey: object;
}

interface Recovery {
    retryAtMs: number;
    resumeAtMs: number;
    jitter: number;
}

interface HttpResponse {
    status: number;
    headers?: unknown;
}

const FALLBACK_MS = [10_000, 20_000, 40_000, 80_000, 119_000];
export const RESUME_JITTER_MS = 1000;
export const resumeJitterMs = (): number => 1 + Math.floor(Math.random() * RESUME_JITTER_MS);
const RECOVERY_WINDOW_MS = 60_000 + RESUME_JITTER_MS;

const retryAfter = (headers: unknown, now: number): number | undefined => {
    if (!headers || typeof headers !== "object") return undefined;
    const fields = headers as Record<string, unknown>;
    const value = typeof fields.get === "function"
        ? fields.get("retry-after")
        : fields[Object.keys(fields).find((name) => name.toLowerCase() === "retry-after") ?? ""];
    if (typeof value !== "string" && typeof value !== "number") return undefined;
    const header = String(value).trim();
    if (!/^\d+$/.test(header) && !/^[a-z]{3}.*\d{2}:\d{2}:\d{2}(?: GMT| \d{4})$/i.test(header)) {
        return undefined;
    }
    const delay = parseRetryAfterMs(header, now);
    return delay !== undefined && Number.isSafeInteger(now + delay) ? delay : undefined;
};

const byOrigin: ReadRateLimitKey = (url) => url.origin;

export default class ReadRateLimiter {
    private pauses = new Map<string, Pause>();
    private readonly recoveries = new WeakMap<object, WeakMap<object, Recovery>>();

    constructor(private readonly key: ReadRateLimitKey = byOrigin) {}

    /** Late responses from a closing client can still extend a gateway pause. */
    public forNextClient(key: ReadRateLimitKey = byOrigin): ReadRateLimiter {
        const next = new ReadRateLimiter(key);
        if (this.key === key) next.pauses = this.pauses;
        return next;
    }

    public async runRead<T extends HttpResponse>(
        url: string | URL,
        request: () => Promise<T>,
        { background = false, schedule }: IReadOptions = {},
    ): Promise<T> {
        return this.run(url, request, true, background, schedule);
    }

    /** Record a write's 429 without delaying or retrying the write. */
    public async runWrite<T extends HttpResponse>(
        url: string | URL,
        request: () => Promise<T>,
    ): Promise<T> {
        return this.run(url, request, false);
    }

    private async run<T extends HttpResponse>(
        url: string | URL,
        request: () => Promise<T>,
        read: boolean,
        background = false,
        schedule?: object,
    ): Promise<T> {
        const group = this.key(new URL(url));
        const previous = this.pauses.get(group);
        const now = Date.now();
        if (read && previous) {
            if (background && schedule && now < previous.retryAtMs + RECOVERY_WINDOW_MS) {
                const resumeAt = this.scheduleResume(schedule, previous, now);
                if (now < resumeAt) throw new ReadRateLimitError(group, previous.retryAtMs, resumeAt);
            } else if (now < previous.retryAtMs) {
                throw new ReadRateLimitError(
                    group, previous.retryAtMs, previous.retryAtMs + (background ? resumeJitterMs() : 0),
                );
            }
        }
        const fallbackCount = previous && now >= previous.retryAtMs ? previous.fallbackCount : 0;
        const recordLimit = (response: HttpResponse): ReadRateLimitError =>
            this.pause(group, response, fallbackCount, background, schedule);

        let response: T;
        try {
            response = await request();
        } catch (error) {
            const rejected = getErrorResponse(error);
            if (rejected?.status === 429) {
                throw recordLimit(rejected);
            }
            throw error;
        }
        if (response.status === 429) {
            throw recordLimit(response);
        }
        if (read && response.status >= 200 && response.status < 300 &&
            previous && this.pauses.get(group) === previous) {
            previous.fallbackCount = 0;
            if (Date.now() >= previous.retryAtMs + RECOVERY_WINDOW_MS) {
                this.pauses.delete(group);
            }
        }
        return response;
    }

    private scheduleResume(schedule: object, pause: Pause, now: number): number {
        let schedules = this.recoveries.get(pause.recoveryKey);
        if (!schedules) {
            schedules = new WeakMap();
            this.recoveries.set(pause.recoveryKey, schedules);
        }
        const previous = schedules.get(schedule);
        if (previous?.retryAtMs === pause.retryAtMs) return previous.resumeAtMs;

        const waiting = previous !== undefined && previous.resumeAtMs > now;
        const jitter = waiting ? previous.jitter : resumeJitterMs();
        const resumeAtMs = Math.max(now, pause.retryAtMs) + jitter;
        schedules.set(schedule, { retryAtMs: pause.retryAtMs, resumeAtMs, jitter });
        return resumeAtMs;
    }

    private pause(
        group: string,
        response: HttpResponse,
        admittedFallbackCount: number,
        background: boolean,
        schedule?: object,
    ): ReadRateLimitError {
        const now = Date.now();
        const previous = this.pauses.get(group);
        const delayFromHeader = retryAfter(response.headers, now);
        const base = FALLBACK_MS[Math.min(admittedFallbackCount, FALLBACK_MS.length - 1)];
        const fallback = Math.min(119_000, base + Math.floor(Math.random() * 1000));
        const pause: Pause = {
            recoveryKey: previous?.recoveryKey ?? {},
            retryAtMs: Math.max(previous?.retryAtMs ?? 0, now + (delayFromHeader ?? fallback)),
            fallbackCount: Math.max(
                previous?.fallbackCount ?? 0,
                delayFromHeader === undefined
                    ? Math.min(admittedFallbackCount + 1, FALLBACK_MS.length)
                    : 0,
            ),
        };
        this.pauses.set(group, pause);
        const resumeAtMs = background && schedule
            ? this.scheduleResume(schedule, pause, now)
            : pause.retryAtMs + (background ? resumeJitterMs() : 0);
        return new ReadRateLimitError(group, pause.retryAtMs, resumeAtMs, true);
    }
}
