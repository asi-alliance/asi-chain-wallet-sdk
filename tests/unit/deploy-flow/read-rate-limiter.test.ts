import assert from "node:assert/strict";
import test from "node:test";
import ReadRateLimiter, { ReadRateLimitError } from "@services/ReadRateLimiter";

const base = "https://node.test";
const now = Date.UTC(2026, 0, 1);
const ok = async () => new Response(null, { status: 200 });
const limited = (retryAfter?: string) => async () => new Response(null, {
    status: 429,
    headers: retryAfter === undefined ? undefined : { "Retry-After": retryAfter },
});

const errorFrom = async (request: Promise<unknown>): Promise<ReadRateLimitError> => {
    try {
        await request;
    } catch (error) {
        assert.ok(error instanceof ReadRateLimitError);
        return error;
    }
    assert.fail("Expected a rate-limit error");
};

test("parallel 429 responses keep the latest deadline, across transport and method", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now });
    const limiter = new ReadRateLimiter();
    let releaseShort!: (result: Response) => void;
    let releaseLong!: (result: Response) => void;
    let releaseSuccess!: (result: Response) => void;
    const short = limiter.runRead(base + "/status", () =>
        new Promise<Response>((resolve) => { releaseShort = resolve; }));
    const long = limiter.runRead(base + "/api/explore-deploy", () =>
        new Promise<Response>((resolve) => { releaseLong = resolve; }));
    const oldSuccess = limiter.runRead(base + "/old", () =>
        new Promise<Response>((resolve) => { releaseSuccess = resolve; }));

    releaseLong(await limited(new Date(now + 65_000).toUTCString())());
    assert.equal((await errorFrom(long)).retryAtMs, now + 65_000);
    t.mock.timers.tick(1_000);
    releaseShort(await limited("10")());
    assert.equal((await errorFrom(short)).retryAtMs, now + 65_000);
    releaseSuccess(await ok());
    await oldSuccess;

    const send = t.mock.fn(ok);
    assert.equal((await errorFrom(limiter.runRead(base + "/api/data-at-name-by-block-hash", send))).retryAtMs, now + 65_000);
    assert.equal(send.mock.callCount(), 0);
    await limiter.runRead("https://other.test/status", send);
    t.mock.timers.tick(64_000);
    await limiter.runRead(base + "/status", send);
    assert.equal(send.mock.callCount(), 2);
});

test("fallback grows, caps, rejects malformed Retry-After and resets after success", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now });
    t.mock.method(Math, "random", () => 0.5);
    const limiter = new ReadRateLimiter();
    for (const delay of [10_500, 20_500, 40_500, 80_500, 119_000, 119_000]) {
        const failure = await errorFrom(limiter.runRead(base, limited("-1"), { background: true }));
        assert.equal(failure.retryAtMs - Date.now(), delay);
        assert.equal(failure.resumeAtMs - failure.retryAtMs, 501);
        assert.ok(failure.resumeAtMs - Date.now() <= 120_000);
        t.mock.timers.tick(failure.resumeAtMs - Date.now());
    }
    await limiter.runRead(base, ok);
    const failure = await errorFrom(limiter.runRead(base, limited()));
    assert.equal(failure.retryAtMs - Date.now(), 10_500);
});

test("a custom gateway key shares a pause and staggers background reads", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now });
    const limiter = new ReadRateLimiter((url) => url.pathname.split("/")[1]);
    await errorFrom(limiter.runRead(base + "/shared/status", limited("10")));
    const send = t.mock.fn(ok);
    t.mock.method(Math, "random", () => 0.1);
    const first = await errorFrom(limiter.runRead(
        "https://validator.test/shared/status", send, { background: true },
    ));
    t.mock.method(Math, "random", () => 0.9);
    const second = await errorFrom(limiter.runRead(
        "https://observer.test/shared/status", send, { background: true },
    ));
    assert.equal(first.retryAtMs, second.retryAtMs);
    assert.equal(second.resumeAtMs - first.resumeAtMs, 800);
    assert.equal(send.mock.callCount(), 0);
    await limiter.runRead(base + "/unrelated/status", send);
    const schedule = {};
    t.mock.method(Math, "random", () => 0);
    const scheduled = await errorFrom(limiter.runRead(base + "/shared/status", send, { background: true, schedule }));
    t.mock.timers.tick(scheduled.resumeAtMs - now);
    t.mock.method(Math, "random", () => 0.99);
    await limiter.runRead(base + "/shared/status", send, { background: true, schedule });
    assert.equal(send.mock.callCount(), 2);
});

test("a parallel wave advances fallback only once and observes an extended pause", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now });
    t.mock.method(Math, "random", () => 0.5);
    const limiter = new ReadRateLimiter();
    const wave = () => Promise.all(Array.from({ length: 5 }, () =>
        errorFrom(limiter.runRead(base, limited()))));
    const first = await wave();
    assert.deepEqual(first.map((error) => error.retryAtMs - now), Array(5).fill(10_500));
    t.mock.timers.tick(10_500);
    const second = await wave();
    assert.deepEqual(second.map((error) => error.retryAtMs - Date.now()), Array(5).fill(20_500));

    const schedule = {};
    const sleeping = await errorFrom(limiter.runRead(base, ok, { background: true, schedule }));
    await errorFrom(limiter.runWrite(base, limited("30")));
    t.mock.timers.tick(sleeping.resumeAtMs - Date.now());
    const extended = await errorFrom(limiter.runRead(base, ok, { background: true, schedule }));
    assert.equal(extended.retryAtMs, now + 40_500);
    t.mock.timers.tick(extended.resumeAtMs - Date.now());
    await limiter.runRead(base, ok, { background: true, schedule });
});

test("a loop alternating two groups keeps both jitter deadlines", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now });
    t.mock.method(Math, "random", () => 0.5);
    const limiter = new ReadRateLimiter();
    const urls = [base, "https://other.test"];
    const options = { background: true, schedule: {} };
    for (const url of urls) await errorFrom(limiter.runRead(url, limited("1"), options));
    t.mock.timers.tick(1_501);
    for (const url of urls) assert.equal((await limiter.runRead(url, ok, options)).status, 200);
});

test("late 429s reach compatible successors even without an initial pause", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now });
    for (const initial of [false, true]) {
        const old = new ReadRateLimiter();
        let release!: (response: Response) => void;
        const pending = old.runRead(base, () => new Promise<Response>((resolve) => { release = resolve; }));
        if (initial) await errorFrom(old.runRead(base, limited("10")));
        const current = old.forNextClient().forNextClient();
        t.mock.timers.tick(1_000);
        release(await limited("120")());
        const limit = await errorFrom(pending);
        t.mock.timers.tick(10_000);
        const send = t.mock.fn(ok);
        assert.equal((await errorFrom(current.runRead(base, send))).retryAtMs, limit.retryAtMs);
        assert.equal(send.mock.callCount(), 0);
        await old.forNextClient((url) => url.origin).runRead(base, send);
        t.mock.timers.tick(110_000);
        await current.runRead(base, send);
        assert.equal(send.mock.callCount(), 2);
    }
});
