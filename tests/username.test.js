const request = require("supertest");

const mockQuery = jest.fn();
const mockSignUp = jest.fn();

jest.mock("../db", () => ({
    pool: {
        query: mockQuery,
    },
}));

jest.mock("../supabaseClient", () => ({
    supabase: {
        auth: {
            signUp: mockSignUp,
            getUser: jest.fn(),
        },
    },
    supabaseAdmin: {},
}));

process.env.SUPABASE_URL = "https://test.supabase.co";
process.env.DOTENV_CONFIG_QUIET = "true";

const app = require("../index");

const NEW_USER = { id: "33333333-3333-4333-8333-333333333333" };

beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
    console.error.mockRestore();
});

describe("unique usernames on signup", () => {
    test("refuses a taken name before creating a login account", async () => {
        mockQuery.mockResolvedValueOnce({ rows: [{ "?column?": 1 }] });

        const response = await request(app).post("/auth/signup").send({
            username: "Kai",
            email: "new@example.com",
            password: "secret123",
        });

        expect(response.status).toBe(409);
        expect(response.body).toEqual({
            error: "That username is already taken",
        });
        // The check ignores upper and lower case.
        expect(mockQuery.mock.calls[0][0]).toContain("LOWER(username) = LOWER($1)");
        expect(mockQuery.mock.calls[0][1]).toEqual(["Kai"]);
        // No half-made account is left behind.
        expect(mockSignUp).not.toHaveBeenCalled();
    });

    test("returns 409 if the same name is saved at the same moment", async () => {
        mockQuery
            .mockResolvedValueOnce({ rows: [] })
            .mockRejectedValueOnce(Object.assign(new Error("duplicate"), { code: "23505" }));
        mockSignUp.mockResolvedValueOnce({
            data: { user: NEW_USER, session: null },
            error: null,
        });

        const response = await request(app).post("/auth/signup").send({
            username: "racer",
            email: "racer@example.com",
            password: "secret123",
        });

        expect(response.status).toBe(409);
        expect(response.body.error).toBe("That username is already taken");
    });

    test("creates the account when the name is free", async () => {
        mockQuery
            .mockResolvedValueOnce({ rows: [] })
            .mockResolvedValueOnce({
                rows: [{ id: NEW_USER.id, username: "fresh", created_at: "now" }],
            });
        mockSignUp.mockResolvedValueOnce({
            data: { user: NEW_USER, session: null },
            error: null,
        });

        const response = await request(app).post("/auth/signup").send({
            username: " fresh ",
            email: "fresh@example.com",
            password: "secret123",
        });

        expect(response.status).toBe(201);
        expect(response.body.user.username).toBe("fresh");
        expect(mockQuery.mock.calls[1][1]).toEqual([NEW_USER.id, "fresh"]);
    });
});
