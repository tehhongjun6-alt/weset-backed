const request = require("supertest");

const mockQuery = jest.fn();
const mockGetUser = jest.fn();

jest.mock("../db", () => ({
    pool: {
        query: mockQuery,
    },
}));

jest.mock("../supabaseClient", () => ({
    supabase: {
        auth: {
            getUser: mockGetUser,
        },
    },
    supabaseAdmin: {},
}));

process.env.SUPABASE_URL = "https://test.supabase.co";
process.env.DOTENV_CONFIG_QUIET = "true";

const app = require("../index");
const aiReview = require("../aiReview");

// The rate limiter counts per user, so each route test logs in as a new
// user. Only the rate limit test reuses one user on purpose.
let userNumber = 0;

function loginAsNewUser() {
    userNumber += 1;
    const id = `00000000-0000-4000-8000-${String(userNumber).padStart(12, "0")}`;

    mockGetUser.mockResolvedValue({
        data: { user: { id, email: "athlete@example.com" } },
        error: null,
    });

    return id;
}

function authenticated(testRequest) {
    return testRequest.set("Authorization", "Bearer valid-test-token");
}

// Rows in the window, then the best weights before the window.
function mockWorkouts(rows, previousBest = []) {
    mockQuery
        .mockResolvedValueOnce({ rows })
        .mockResolvedValueOnce({ rows: previousBest });
}

function groqReply(review) {
    return {
        ok: true,
        status: 200,
        json: async () => ({
            choices: [{ message: { content: JSON.stringify(review) } }],
        }),
    };
}

const WEEK_ROWS = [
    {
        workout_date: "2026-12-12",
        body_part: "chest",
        exercise_name: "Bench Press",
        sets: 3,
        reps: 8,
        weight: "62.50",
    },
    {
        workout_date: "2026-12-12",
        body_part: "chest",
        exercise_name: "bench press ",
        sets: 2,
        reps: 8,
        weight: "60.00",
    },
    {
        workout_date: "2026-12-10",
        body_part: "leg",
        exercise_name: "Squat",
        sets: 4,
        reps: 5,
        weight: "80.00",
    },
];

beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "error").mockImplementation(() => {});
    process.env.GROQ_API_KEY = "test-groq-key";
    global.fetch = jest.fn();
});

afterEach(() => {
    console.error.mockRestore();
});

afterAll(() => {
    delete global.fetch;
    delete process.env.GROQ_API_KEY;
});

describe("date facts", () => {
    test("todayInMalaysia is 8 hours ahead of UTC", () => {
        // 20:00 UTC on 13 Dec is already 04:00 on 14 Dec in Malaysia.
        expect(aiReview.todayInMalaysia(new Date("2026-12-13T20:00:00Z"))).toBe(
            "2026-12-14"
        );
        expect(aiReview.todayInMalaysia(new Date("2026-12-13T15:59:00Z"))).toBe(
            "2026-12-13"
        );
    });

    test("a 7 day window is today and the 6 days before it", () => {
        expect(aiReview.windowStart("2026-12-14", 7)).toBe("2026-12-08");
        expect(aiReview.windowStart("2026-12-14", 14)).toBe("2026-12-01");
        expect(aiReview.windowStart("2026-03-02", 7)).toBe("2026-02-24");
    });
});

describe("buildFacts", () => {
    test("counts sessions, sets, volume and body parts", () => {
        const facts = aiReview.buildFacts(WEEK_ROWS, [], {
            days: 7,
            today: "2026-12-14",
        });

        expect(facts).toMatchObject({
            days: 7,
            from: "2026-12-08",
            to: "2026-12-14",
            sessions: 2,
            totalSets: 9,
            // 3*8*62.5 + 2*8*60 + 4*5*80 = 1500 + 960 + 1600
            totalVolumeKg: 4060,
            bodyPartsTrained: [
                { bodyPart: "chest", sets: 5 },
                { bodyPart: "leg", sets: 4 },
            ],
            bodyPartsMissed: ["shoulder", "arm", "core", "back"],
        });

        // "Bench Press" and "bench press " are the same exercise.
        expect(facts.topExercises).toEqual([
            { exercise: "Bench Press", sets: 5, bestWeight: 62.5 },
            { exercise: "Squat", sets: 4, bestWeight: 80 },
        ]);
    });

    test("a PR needs an earlier best to beat", () => {
        const facts = aiReview.buildFacts(
            WEEK_ROWS,
            [
                { exercise_key: "bench press", best_weight: "60.00" },
                { exercise_key: "squat", best_weight: "80.00" },
            ],
            { days: 7, today: "2026-12-14" }
        );

        // Bench beat 60, squat only matched 80.
        expect(facts.personalRecords).toEqual([
            { exercise: "Bench Press", newBest: 62.5, previousBest: 60 },
        ]);
    });

    test("an exercise with no history is not a PR", () => {
        const facts = aiReview.buildFacts(WEEK_ROWS, [], {
            days: 7,
            today: "2026-12-14",
        });

        expect(facts.personalRecords).toEqual([]);
    });
});

describe("validateReview", () => {
    test("trims and keeps at most 3 suggestions", () => {
        expect(
            aiReview.validateReview({
                summary: "  Good week.  ",
                suggestions: [" a ", "b", "", "c", "d"],
            })
        ).toEqual({ summary: "Good week.", suggestions: ["a", "b", "c"] });
    });

    test("rejects an empty summary or too few suggestions", () => {
        expect(() =>
            aiReview.validateReview({ summary: " ", suggestions: ["a", "b"] })
        ).toThrow();
        expect(() =>
            aiReview.validateReview({ summary: "Ok", suggestions: ["a"] })
        ).toThrow();
    });
});

describe("POST /ai/weekly-review", () => {
    test("rejects a request without an access token", async () => {
        const response = await request(app).post("/ai/weekly-review").send({});

        expect(response.status).toBe(401);
        expect(mockQuery).not.toHaveBeenCalled();
        expect(global.fetch).not.toHaveBeenCalled();
    });

    test("only accepts 7 or 14 days", async () => {
        loginAsNewUser();

        const response = await authenticated(
            request(app).post("/ai/weekly-review")
        ).send({ days: 30 });

        expect(response.status).toBe(400);
        expect(response.body).toEqual({ error: "Days must be 7 or 14" });
        expect(mockQuery).not.toHaveBeenCalled();
    });

    test("returns the AI review with server-made facts", async () => {
        const userId = loginAsNewUser();
        mockWorkouts(WEEK_ROWS, [
            { exercise_key: "bench press", best_weight: "60.00" },
        ]);
        global.fetch.mockResolvedValueOnce(
            groqReply({
                summary: "Solid week with a bench PR.",
                suggestions: ["Train back.", "Add a core day."],
            })
        );

        const response = await authenticated(
            request(app).post("/ai/weekly-review")
        ).send({ days: 7 });

        expect(response.status).toBe(200);
        expect(response.body.source).toBe("ai");
        expect(response.body.review).toEqual({
            summary: "Solid week with a bench PR.",
            suggestions: ["Train back.", "Add a core day."],
        });
        expect(response.body.facts.sessions).toBe(2);
        expect(response.body.facts.personalRecords).toHaveLength(1);

        // Only this user's workouts are read.
        expect(mockQuery.mock.calls[0][1][0]).toBe(userId);

        // The key stays on the server, and the strict schema is sent.
        const [url, options] = global.fetch.mock.calls[0];
        const body = JSON.parse(options.body);
        expect(url).toBe("https://api.groq.com/openai/v1/chat/completions");
        expect(options.headers.Authorization).toBe("Bearer test-groq-key");
        expect(body.model).toBe("openai/gpt-oss-120b");
        expect(body.messages[0].role).toBe("system");
        expect(body.response_format.json_schema.strict).toBe(true);

        // Send the minimum: no email or user id goes to the AI.
        expect(options.body).not.toContain("athlete@example.com");
        expect(options.body).not.toContain(userId);
    });

    test("falls back to the template when Groq fails", async () => {
        loginAsNewUser();
        mockWorkouts(WEEK_ROWS);
        global.fetch.mockResolvedValueOnce({
            ok: false,
            status: 401,
            json: async () => ({}),
        });

        const response = await authenticated(
            request(app).post("/ai/weekly-review")
        ).send({ days: 7 });

        expect(response.status).toBe(200);
        expect(response.body.source).toBe("template");
        expect(response.body.review.summary).toContain("2 day(s)");
        expect(response.body.review.suggestions.length).toBeGreaterThanOrEqual(2);
    });

    test("falls back to the template when the key is missing", async () => {
        loginAsNewUser();
        delete process.env.GROQ_API_KEY;
        mockWorkouts(WEEK_ROWS);

        const response = await authenticated(
            request(app).post("/ai/weekly-review")
        ).send({ days: 14 });

        expect(response.status).toBe(200);
        expect(response.body.source).toBe("template");
        expect(response.body.facts.days).toBe(14);
        expect(global.fetch).not.toHaveBeenCalled();
    });

    test("falls back to the template when the AI reply has the wrong shape", async () => {
        loginAsNewUser();
        mockWorkouts(WEEK_ROWS);
        global.fetch.mockResolvedValueOnce(
            groqReply({ summary: "", suggestions: [] })
        );

        const response = await authenticated(
            request(app).post("/ai/weekly-review")
        ).send({});

        expect(response.status).toBe(200);
        expect(response.body.source).toBe("template");
    });

    test("does not call Groq when there are no workouts", async () => {
        loginAsNewUser();
        mockWorkouts([]);

        const response = await authenticated(
            request(app).post("/ai/weekly-review")
        ).send({ days: 7 });

        expect(response.status).toBe(200);
        expect(response.body.source).toBe("empty");
        expect(response.body.review).toBeNull();
        expect(global.fetch).not.toHaveBeenCalled();
    });

    test("returns 500 when the database fails", async () => {
        loginAsNewUser();
        mockQuery.mockRejectedValueOnce(new Error("db down"));

        const response = await authenticated(
            request(app).post("/ai/weekly-review")
        ).send({ days: 7 });

        expect(response.status).toBe(500);
        expect(response.body).toEqual({ error: "Unable to load your workouts" });
    });

    test("limits each user to 5 reviews a minute", async () => {
        loginAsNewUser();

        const statuses = [];
        for (let i = 0; i < 6; i += 1) {
            mockWorkouts([]);
            const response = await authenticated(
                request(app).post("/ai/weekly-review")
            ).send({ days: 7 });
            statuses.push(response.status);
        }

        expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    });
});
