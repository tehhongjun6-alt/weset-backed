const request = require("supertest");

const mockQuery = jest.fn();
const mockGetUser = jest.fn();
const mockStorageFrom = jest.fn();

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
    supabaseAdmin: {
        storage: {
            from: mockStorageFrom,
        },
    },
}));

process.env.API_NINJAS_KEY = "test-ninjas-key";
process.env.USDA_API_KEY = "test-usda-key";
process.env.SUPABASE_URL = "https://test.supabase.co";
process.env.DOTENV_CONFIG_QUIET = "true";

const app = require("../index");

const USER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_USER_ID = "22222222-2222-4222-8222-222222222222";

function authenticated(testRequest) {
    return testRequest.set("Authorization", "Bearer valid-test-token");
}

beforeEach(() => {
    jest.clearAllMocks();

    mockGetUser.mockResolvedValue({
        data: {
            user: {
                id: USER_ID,
                email: "athlete@example.com",
            },
        },
        error: null,
    });

    global.fetch = jest.fn();
});

afterAll(() => {
    delete global.fetch;
});

describe("authentication", () => {
    test("rejects a protected request without an access token", async () => {
        const response = await request(app).get("/workouts");

        expect(response.status).toBe(401);
        expect(response.body).toEqual({
            error: "Access token is required",
        });
        expect(mockQuery).not.toHaveBeenCalled();
    });
});

describe("workout CRUD and ownership", () => {
    const workout = {
        id: 7,
        user_id: USER_ID,
        workout_date: "2026-10-30",
        body_part: "chest",
        exercise_name: "Bench Press",
        sets: 4,
        reps: 8,
        weight: 60,
    };

    test("creates a workout for the signed-in user", async () => {
        mockQuery.mockResolvedValueOnce({ rows: [workout] });

        const response = await authenticated(
            request(app).post("/workouts")
        ).send({
            workout_date: "2026-10-30",
            body_part: "chest",
            exercise_name: "Bench Press",
            sets: 4,
            reps: 8,
            weight: 60,
        });

        expect(response.status).toBe(201);
        expect(response.body).toEqual(workout);
        expect(mockQuery.mock.calls[0][1]).toEqual([
            USER_ID,
            "2026-10-30",
            "chest",
            "Bench Press",
            4,
            8,
            60,
        ]);
    });

    test("updates a workout owned by the signed-in user", async () => {
        const updatedWorkout = { ...workout, reps: 10 };
        mockQuery.mockResolvedValueOnce({ rows: [updatedWorkout] });

        const response = await authenticated(
            request(app).patch("/workouts/7")
        ).send({ reps: 10 });

        expect(response.status).toBe(200);
        expect(response.body.reps).toBe(10);
        expect(mockQuery.mock.calls[0][1]).toEqual([
            null,
            null,
            null,
            undefined,
            10,
            undefined,
            7,
            USER_ID,
        ]);
    });

    test("returns 404 when updating a workout not owned by the user", async () => {
        mockQuery.mockResolvedValueOnce({ rows: [] });

        const response = await authenticated(
            request(app).patch("/workouts/99")
        ).send({ reps: 10 });

        expect(response.status).toBe(404);
        expect(response.body.error).toBe("Workout not found");
        expect(mockQuery.mock.calls[0][1].slice(-2)).toEqual([99, USER_ID]);
    });

    test("deletes a workout owned by the signed-in user", async () => {
        mockQuery.mockResolvedValueOnce({ rows: [{ id: 7 }] });

        const response = await authenticated(
            request(app).delete("/workouts/7")
        );

        expect(response.status).toBe(200);
        expect(response.body).toEqual({
            message: "Workout deleted successfully",
            id: 7,
        });
        expect(mockQuery.mock.calls[0][1]).toEqual([7, USER_ID]);
    });

    test("returns 404 when deleting a workout not owned by the user", async () => {
        mockQuery.mockResolvedValueOnce({ rows: [] });

        const response = await authenticated(
            request(app).delete("/workouts/99")
        );

        expect(response.status).toBe(404);
        expect(response.body.error).toBe("Workout not found");
        expect(mockQuery.mock.calls[0][1]).toEqual([99, USER_ID]);
    });
});

describe("workout progress", () => {
    test("requires authentication", async () => {
        const response = await request(app).get("/workouts/progress");

        expect(response.status).toBe(401);
        expect(mockQuery).not.toHaveBeenCalled();
    });

    test("lists the exercises the user has logged", async () => {
        const exercises = [
            {
                exercise_name: "Bench Press",
                sessions: 3,
                last_date: "2026-12-10",
            },
        ];
        mockQuery.mockResolvedValueOnce({ rows: exercises });

        const response = await authenticated(
            request(app).get("/workouts/progress")
        );

        expect(response.status).toBe(200);
        expect(response.body).toEqual({ exercises });
        expect(mockQuery.mock.calls[0][1]).toEqual([USER_ID]);
    });

    test("returns one point per day for an exercise", async () => {
        const points = [
            {
                date: "2026-12-01",
                max_weight: 60,
                volume: 1800,
                total_sets: 3,
                total_reps: 30,
            },
            {
                date: "2026-12-05",
                max_weight: 65,
                volume: 2080,
                total_sets: 4,
                total_reps: 32,
            },
        ];
        mockQuery.mockResolvedValueOnce({ rows: points });

        const response = await authenticated(
            request(app)
                .get("/workouts/progress")
                .query({ exercise: "  Bench Press " })
        );

        expect(response.status).toBe(200);
        expect(response.body).toEqual({
            exercise: "Bench Press",
            points,
        });
        // Only the signed-in user's workouts are read.
        expect(mockQuery.mock.calls[0][1]).toEqual([
            USER_ID,
            "  Bench Press ",
        ]);
        expect(mockQuery.mock.calls[0][0]).toContain("user_id = $1");
    });

    test("rejects an empty exercise name", async () => {
        const response = await authenticated(
            request(app).get("/workouts/progress").query({ exercise: "  " })
        );

        expect(response.status).toBe(400);
        expect(response.body.error).toBe("Choose an exercise");
        expect(mockQuery).not.toHaveBeenCalled();
    });

    test("returns 500 when the database fails", async () => {
        mockQuery.mockRejectedValueOnce(new Error("db down"));
        jest.spyOn(console, "error").mockImplementation(() => {});

        const response = await authenticated(
            request(app)
                .get("/workouts/progress")
                .query({ exercise: "Squat" })
        );

        expect(response.status).toBe(500);
        expect(response.body.error).toBe("Unable to load progress");
        console.error.mockRestore();
    });
});

describe("posts", () => {
    test("creates a post for the signed-in user", async () => {
        const post = {
            id: 3,
            author_id: USER_ID,
            content: "Morning workout",
            visibility: "friends-only",
            image_url: null,
            image_path: null,
        };
        mockQuery.mockResolvedValueOnce({ rows: [post] });

        const response = await authenticated(
            request(app).post("/posts")
        ).send({
            content: " Morning workout ",
            visibility: "friends-only",
        });

        expect(response.status).toBe(201);
        expect(response.body).toEqual(post);
        expect(mockQuery.mock.calls[0][1]).toEqual([
            USER_ID,
            "Morning workout",
            "friends-only",
            null,
            null,
        ]);
    });

    test("returns posts visible to the signed-in user", async () => {
        const posts = [
            {
                id: 3,
                author_id: OTHER_USER_ID,
                author: "training_friend",
                content: "Leg day",
                visibility: "friends-only",
                image_path: null,
            },
        ];
        mockQuery.mockResolvedValueOnce({ rows: posts });

        const response = await authenticated(request(app).get("/posts"));

        expect(response.status).toBe(200);
        expect(response.body).toEqual({
            posts: posts.map((post) => ({
                ...post,
                author_avatar_url: null,
            })),
            has_more: false,
            next_cursor: null,
        });
        // userId, author filter, cursor, page size + 1 extra row
        expect(mockQuery.mock.calls[0][1]).toEqual([USER_ID, null, null, 21]);
    });

    test("returns one page and a cursor when more posts exist", async () => {
        const rows = [12, 11, 10].map((id) => ({
            id,
            author_id: USER_ID,
            content: `Post ${id}`,
            image_path: null,
        }));
        mockQuery.mockResolvedValueOnce({ rows });

        const response = await authenticated(
            request(app).get("/posts?limit=2&cursor=13")
        );

        expect(response.status).toBe(200);
        expect(response.body.posts.map((post) => post.id)).toEqual([12, 11]);
        expect(response.body.has_more).toBe(true);
        expect(response.body.next_cursor).toBe(11);
        expect(mockQuery.mock.calls[0][1]).toEqual([USER_ID, null, 13, 3]);
    });

    test("filters posts by author", async () => {
        mockQuery.mockResolvedValueOnce({ rows: [] });

        const response = await authenticated(
            request(app).get(`/posts?author=${OTHER_USER_ID}`)
        );

        expect(response.status).toBe(200);
        expect(mockQuery.mock.calls[0][1]).toEqual([
            USER_ID,
            OTHER_USER_ID,
            null,
            21,
        ]);
    });

    test.each([
        ["limit=0", "Limit must be a whole number from 1 to 50"],
        ["limit=51", "Limit must be a whole number from 1 to 50"],
        ["cursor=abc", "Invalid cursor"],
        ["author=not-a-uuid", "Invalid author ID"],
    ])("rejects a bad query: %s", async (query, error) => {
        const response = await authenticated(
            request(app).get(`/posts?${query}`)
        );

        expect(response.status).toBe(400);
        expect(response.body).toEqual({ error });
        expect(mockQuery).not.toHaveBeenCalled();
    });

    test("updates a post owned by the signed-in user", async () => {
        const updated = {
            id: 3,
            content: "Edited caption",
            visibility: "public",
        };
        mockQuery.mockResolvedValueOnce({ rows: [updated] });

        const response = await authenticated(
            request(app).patch("/posts/3")
        ).send({ content: "  Edited caption  " });

        expect(response.status).toBe(200);
        expect(response.body).toEqual(updated);
        expect(mockQuery.mock.calls[0][1]).toEqual([
            "Edited caption",
            null,
            3,
            USER_ID,
        ]);
    });

    test("rejects an empty post edit", async () => {
        const response = await authenticated(
            request(app).patch("/posts/3")
        ).send({ content: "   " });

        expect(response.status).toBe(400);
        expect(response.body).toEqual({
            error: "Post content cannot be empty",
        });
        expect(mockQuery).not.toHaveBeenCalled();
    });

    test("returns 404 when editing a post not owned by the user", async () => {
        mockQuery.mockResolvedValueOnce({ rows: [] });

        const response = await authenticated(
            request(app).patch("/posts/99")
        ).send({ visibility: "friends-only" });

        expect(response.status).toBe(404);
        expect(response.body).toEqual({ error: "Post not found" });
    });

    test("deletes a post and its image", async () => {
        const mockRemove = jest.fn().mockResolvedValue({ error: null });
        mockStorageFrom.mockReturnValue({ remove: mockRemove });
        mockQuery.mockResolvedValueOnce({
            rows: [{ id: 3, image_path: `${USER_ID}/photo.jpg` }],
        });

        const response = await authenticated(
            request(app).delete("/posts/3")
        );

        expect(response.status).toBe(200);
        expect(response.body).toEqual({
            message: "Post deleted successfully",
            id: 3,
        });
        expect(mockQuery.mock.calls[0][1]).toEqual([3, USER_ID]);
        expect(mockStorageFrom).toHaveBeenCalledWith("post-images");
        expect(mockRemove).toHaveBeenCalledWith([`${USER_ID}/photo.jpg`]);
    });

    test("returns 404 when deleting a post not owned by the user", async () => {
        mockQuery.mockResolvedValueOnce({ rows: [] });

        const response = await authenticated(
            request(app).delete("/posts/99")
        );

        expect(response.status).toBe(404);
        expect(response.body).toEqual({ error: "Post not found" });
        expect(mockStorageFrom).not.toHaveBeenCalled();
    });
});

describe("profiles", () => {
    const savedUser = {
        id: USER_ID,
        username: "new_name",
        bio: "Lifting every morning",
        avatar_path: null,
        created_at: "2026-10-01T00:00:00.000Z",
    };

    test("returns bio and avatar URL from whoami", async () => {
        mockQuery.mockResolvedValueOnce({
            rows: [{ ...savedUser, avatar_path: `${USER_ID}/a.png` }],
        });

        const response = await authenticated(request(app).get("/whoami"));

        expect(response.status).toBe(200);
        expect(response.body.bio).toBe("Lifting every morning");
        expect(response.body.avatar_url).toBe(
            `https://test.supabase.co/storage/v1/object/public/avatars/${USER_ID}/a.png`
        );
    });

    test("updates only the fields that were sent", async () => {
        mockQuery
            .mockResolvedValueOnce({ rows: [{ avatar_path: null }] })
            .mockResolvedValueOnce({ rows: [savedUser] });

        const response = await authenticated(
            request(app).patch("/me")
        ).send({ username: " new_name ", bio: " Lifting every morning " });

        expect(response.status).toBe(200);
        expect(response.body).toEqual({
            id: USER_ID,
            username: "new_name",
            bio: "Lifting every morning",
            avatar_url: null,
            created_at: savedUser.created_at,
        });

        const [sql, values] = mockQuery.mock.calls[1];
        expect(sql).toContain("SET username = $1, bio = $2");
        expect(sql).not.toContain("avatar_path =");
        expect(values).toEqual(["new_name", "Lifting every morning", USER_ID]);
    });

    test("replaces the avatar and deletes the old file", async () => {
        const mockRemove = jest.fn().mockResolvedValue({ error: null });
        mockStorageFrom.mockReturnValue({ remove: mockRemove });
        mockQuery
            .mockResolvedValueOnce({
                rows: [{ avatar_path: `${USER_ID}/old.png` }],
            })
            .mockResolvedValueOnce({
                rows: [{ ...savedUser, avatar_path: `${USER_ID}/new.png` }],
            });

        const response = await authenticated(
            request(app).patch("/me")
        ).send({ avatar_path: `${USER_ID}/new.png` });

        expect(response.status).toBe(200);
        expect(response.body.avatar_url).toContain(`/avatars/${USER_ID}/new.png`);
        expect(mockStorageFrom).toHaveBeenCalledWith("avatars");
        expect(mockRemove).toHaveBeenCalledWith([`${USER_ID}/old.png`]);
    });

    test.each([
        [{}, "Provide username, bio or avatar to update"],
        [{ username: "ab" }, "Username must be 3 to 30 letters, numbers, _ or ."],
        [{ username: "has space" }, "Username must be 3 to 30 letters, numbers, _ or ."],
        [{ bio: "x".repeat(161) }, "Bio must be text of at most 160 characters"],
        [{ avatar_path: `${OTHER_USER_ID}/a.png` }, "Invalid avatar image"],
        [{ avatar_path: `${USER_ID}/../a.png` }, "Invalid avatar image"],
    ])("rejects a bad profile edit %#", async (body, error) => {
        const response = await authenticated(
            request(app).patch("/me")
        ).send(body);

        expect(response.status).toBe(400);
        expect(response.body).toEqual({ error });
        expect(mockQuery).not.toHaveBeenCalled();
    });

    test("returns 409 when the username is taken", async () => {
        const duplicate = new Error("duplicate key");
        duplicate.code = "23505";
        mockQuery
            .mockResolvedValueOnce({ rows: [{ avatar_path: null }] })
            .mockRejectedValueOnce(duplicate);

        const response = await authenticated(
            request(app).patch("/me")
        ).send({ username: "taken_name" });

        expect(response.status).toBe(409);
        expect(response.body).toEqual({
            error: "That username is already taken",
        });
    });

    test("returns another user's public profile", async () => {
        mockQuery.mockResolvedValueOnce({
            rows: [
                {
                    id: OTHER_USER_ID,
                    username: "training_friend",
                    bio: "",
                    avatar_path: null,
                    created_at: "2026-10-01T00:00:00.000Z",
                    followers_count: 3,
                    following_count: 1,
                    is_following: true,
                    follows_you: false,
                    friendship_status: null,
                },
            ],
        });

        const response = await authenticated(
            request(app).get(`/users/${OTHER_USER_ID}`)
        );

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({
            id: OTHER_USER_ID,
            followers_count: 3,
            is_following: true,
            friendship_status: "none",
            avatar_url: null,
            is_me: false,
        });
        expect(response.body).not.toHaveProperty("avatar_path");
        expect(mockQuery.mock.calls[0][1]).toEqual([OTHER_USER_ID, USER_ID]);
    });

    test("returns 404 for an unknown user", async () => {
        mockQuery.mockResolvedValueOnce({ rows: [] });

        const response = await authenticated(
            request(app).get(`/users/${OTHER_USER_ID}`)
        );

        expect(response.status).toBe(404);
    });
});

describe("follows", () => {
    test("follows another user", async () => {
        mockQuery
            .mockResolvedValueOnce({ rows: [] })
            .mockResolvedValueOnce({ rows: [{ count: 4 }] });

        const response = await authenticated(
            request(app).post(`/users/${OTHER_USER_ID}/follow`)
        );

        expect(response.status).toBe(201);
        expect(response.body).toEqual({
            is_following: true,
            followers_count: 4,
        });
        expect(mockQuery.mock.calls[0][1]).toEqual([USER_ID, OTHER_USER_ID]);
    });

    test("cannot follow yourself", async () => {
        const response = await authenticated(
            request(app).post(`/users/${USER_ID}/follow`)
        );

        expect(response.status).toBe(400);
        expect(response.body).toEqual({
            error: "You cannot follow yourself",
        });
        expect(mockQuery).not.toHaveBeenCalled();
    });

    test("returns 404 when following a user that does not exist", async () => {
        const missingUser = new Error("foreign key");
        missingUser.code = "23503";
        mockQuery.mockRejectedValueOnce(missingUser);

        const response = await authenticated(
            request(app).post(`/users/${OTHER_USER_ID}/follow`)
        );

        expect(response.status).toBe(404);
    });

    test("unfollows a user", async () => {
        mockQuery
            .mockResolvedValueOnce({ rows: [] })
            .mockResolvedValueOnce({ rows: [{ count: 3 }] });

        const response = await authenticated(
            request(app).delete(`/users/${OTHER_USER_ID}/follow`)
        );

        expect(response.status).toBe(200);
        expect(response.body).toEqual({
            is_following: false,
            followers_count: 3,
        });
    });
});

describe("friends", () => {
    test("sends a friend request", async () => {
        const friendship = {
            id: 5,
            requester_id: USER_ID,
            receiver_id: OTHER_USER_ID,
            status: "pending",
        };

        mockQuery
            .mockResolvedValueOnce({
                rows: [{ id: OTHER_USER_ID, username: "training_friend" }],
            })
            .mockResolvedValueOnce({ rows: [] })
            .mockResolvedValueOnce({ rows: [friendship] });

        const response = await authenticated(
            request(app).post("/friend-requests")
        ).send({ receiver_id: OTHER_USER_ID });

        expect(response.status).toBe(201);
        expect(response.body).toEqual(friendship);
        expect(mockQuery).toHaveBeenCalledTimes(3);
    });

    test("accepts a pending friend request received by the user", async () => {
        const friendship = {
            id: 5,
            requester_id: OTHER_USER_ID,
            receiver_id: USER_ID,
            status: "accepted",
        };
        mockQuery.mockResolvedValueOnce({ rows: [friendship] });

        const response = await authenticated(
            request(app).patch("/friend-requests/5/accept")
        );

        expect(response.status).toBe(200);
        expect(response.body.status).toBe("accepted");
        expect(mockQuery.mock.calls[0][1]).toEqual([
            "accepted",
            5,
            USER_ID,
            "pending",
        ]);
    });

    test("lists accepted friendships in both directions", async () => {
        const sentFriend = {
            id: OTHER_USER_ID,
            username: "training_friend",
        };
        const receivedFriend = {
            id: "33333333-3333-4333-8333-333333333333",
            username: "gym_partner",
        };

        mockQuery
            .mockResolvedValueOnce({ rows: [sentFriend] })
            .mockResolvedValueOnce({ rows: [receivedFriend] });

        const response = await authenticated(request(app).get("/friends"));

        expect(response.status).toBe(200);
        expect(response.body).toEqual([sentFriend, receivedFriend]);
        expect(mockQuery).toHaveBeenCalledTimes(2);
    });
});

describe("exercise searches", () => {
    test("returns exercise suggestions from API Ninjas", async () => {
        const exercises = [
            {
                name: "Bench Press",
                muscle: "chest",
                difficulty: "beginner",
            },
        ];
        global.fetch.mockResolvedValueOnce({
            ok: true,
            json: jest.fn().mockResolvedValue(exercises),
        });

        const response = await authenticated(
            request(app).get("/exercise-suggestions?muscle=chest")
        );

        expect(response.status).toBe(200);
        expect(response.body).toEqual(exercises);
        expect(global.fetch).toHaveBeenCalledWith(
            "https://api.api-ninjas.com/v1/exercises?muscle=chest",
            {
                headers: {
                    "X-Api-Key": "test-ninjas-key",
                },
            }
        );
    });

    test("filters and maps free-exercise-db image results", async () => {
        global.fetch.mockResolvedValueOnce({
            ok: true,
            json: jest.fn().mockResolvedValue([
                {
                    id: "bench-press",
                    name: "Bench Press",
                    level: "beginner",
                    equipment: "barbell",
                    category: "strength",
                    primaryMuscles: ["chest"],
                    secondaryMuscles: ["triceps"],
                    instructions: ["Lower the bar", "Press upward"],
                    images: ["bench-press/0.jpg"],
                },
                {
                    id: "squat",
                    name: "Squat",
                    level: "beginner",
                    equipment: "barbell",
                    category: "strength",
                    primaryMuscles: ["quadriceps"],
                    secondaryMuscles: [],
                    instructions: ["Squat down"],
                    images: ["squat/0.jpg"],
                },
            ]),
        });

        const response = await authenticated(
            request(app).get("/exercise-images?name=bench")
        );

        expect(response.status).toBe(200);
        expect(response.body).toHaveLength(1);
        expect(response.body[0]).toMatchObject({
            id: "bench-press",
            name: "Bench Press",
            images: [
                "https://raw.githubusercontent.com/yuhonas/free-exercise-db/main/exercises/bench-press/0.jpg",
            ],
        });
    });
});

describe("food searches", () => {
    test("maps USDA nutrition data into the frontend food format", async () => {
        global.fetch.mockResolvedValueOnce({
            ok: true,
            json: jest.fn().mockResolvedValue({
                foods: [
                    {
                        fdcId: 1001,
                        description: "ORANGE, RAW",
                        brandOwner: null,
                        servingSize: 100,
                        servingSizeUnit: "g",
                        foodNutrients: [
                            {
                                nutrientName: "Energy",
                                value: 47,
                                unitName: "KCAL",
                            },
                            {
                                nutrientName: "Protein",
                                value: 0.9,
                                unitName: "G",
                            },
                            {
                                nutrientName: "Carbohydrate, by difference",
                                value: 11.8,
                                unitName: "G",
                            },
                            {
                                nutrientName: "Total lipid (fat)",
                                value: 0.1,
                                unitName: "G",
                            },
                        ],
                    },
                ],
            }),
        });

        const response = await authenticated(
            request(app).get("/food-calories?query=orange")
        );

        expect(response.status).toBe(200);
        expect(response.body[0]).toMatchObject({
            id: 1001,
            name: "ORANGE, RAW",
            calories: 47,
            protein: 0.9,
            carbohydrates: 11.8,
            fat: 0.1,
            image_url:
                "https://www.themealdb.com/images/ingredients/orange.png",
        });
        expect(global.fetch.mock.calls[0][0]).toContain(
            "api.nal.usda.gov/fdc/v1/foods/search"
        );
    });

    test("maps TheMealDB meal search results", async () => {
        global.fetch.mockResolvedValueOnce({
            ok: true,
            json: jest.fn().mockResolvedValue({
                meals: [
                    {
                        idMeal: "52772",
                        strMeal: "Teriyaki Chicken",
                        strCategory: "Chicken",
                        strArea: "Japanese",
                        strMealThumb: "https://example.com/meal.jpg",
                        strInstructions: "Cook the chicken.",
                        strYoutube: "https://youtube.com/watch?v=test",
                        strIngredient1: "Chicken",
                        strMeasure1: "500 g",
                        strIngredient2: "Soy sauce",
                        strMeasure2: "2 tbsp",
                    },
                ],
            }),
        });

        const response = await authenticated(
            request(app).get("/meal-ideas?search=chicken")
        );

        expect(response.status).toBe(200);
        expect(response.body[0]).toMatchObject({
            id: "52772",
            name: "Teriyaki Chicken",
            ingredients: [
                { name: "Chicken", measure: "500 g" },
                { name: "Soy sauce", measure: "2 tbsp" },
            ],
        });
    });
});

describe("routines", () => {
    const routineBody = {
        title: "Push Day",
        description: "Chest and shoulders",
        visibility: "public",
        exercises: [
            {
                body_part: "chest",
                exercise_name: " Bench Press ",
                sets: 4,
                reps: 8,
                weight: 60,
            },
            {
                body_part: "shoulder",
                exercise_name: "Shoulder Press",
                sets: 3,
                reps: 10,
            },
        ],
    };

    const listRow = {
        id: 5,
        title: "Push Day",
        description: "",
        visibility: "public",
        author_id: OTHER_USER_ID,
        author: "mika",
        author_avatar_path: null,
        copy_count: 2,
        copied_from_id: null,
        created_at: "2026-12-01T00:00:00.000Z",
        exercise_count: 2,
        body_parts: ["chest", "shoulder"],
    };

    test("creates a routine with its exercises in one query", async () => {
        mockQuery.mockResolvedValueOnce({ rows: [{ id: 9 }] });

        const response = await authenticated(
            request(app).post("/routines").send(routineBody)
        );

        expect(response.status).toBe(201);
        expect(response.body).toEqual({ id: 9 });

        const [sql, values] = mockQuery.mock.calls[0];
        expect(sql).toContain("INSERT INTO routine_exercises");
        expect(values.slice(0, 4)).toEqual([
            USER_ID,
            "Push Day",
            "Chest and shoulders",
            "public",
        ]);
        expect(JSON.parse(values[4])).toEqual([
            {
                body_part: "chest",
                exercise_name: "Bench Press",
                sets: 4,
                reps: 8,
                weight: 60,
            },
            {
                body_part: "shoulder",
                exercise_name: "Shoulder Press",
                sets: 3,
                reps: 10,
                weight: 0,
            },
        ]);
    });

    test.each([
        [{ ...routineBody, title: "  " }, "Title must be 1 to 80 characters"],
        [{ ...routineBody, visibility: "friends" }, "Visibility must be public or private"],
        [{ ...routineBody, exercises: [] }, "Add 1 to 20 exercises"],
        [
            {
                ...routineBody,
                exercises: [{ ...routineBody.exercises[0], sets: 0 }],
            },
            "Exercise 1: sets must be a positive integer",
        ],
        [
            {
                ...routineBody,
                exercises: [
                    routineBody.exercises[0],
                    { ...routineBody.exercises[1], body_part: "neck" },
                ],
            },
            "Exercise 2: choose a valid body part",
        ],
    ])("rejects an invalid routine", async (body, message) => {
        const response = await authenticated(
            request(app).post("/routines").send(body)
        );

        expect(response.status).toBe(400);
        expect(response.body.error).toBe(message);
        expect(mockQuery).not.toHaveBeenCalled();
    });

    test("lists another user's public routines", async () => {
        mockQuery.mockResolvedValueOnce({ rows: [listRow] });

        const response = await authenticated(
            request(app).get("/routines").query({ author: OTHER_USER_ID })
        );

        expect(response.status).toBe(200);
        expect(response.body.routines[0]).toMatchObject({
            id: 5,
            author: "mika",
            author_avatar_url: null,
            is_mine: false,
        });
        expect(response.body.routines[0]).not.toHaveProperty(
            "author_avatar_path"
        );
        expect(mockQuery.mock.calls[0][0]).toContain(
            "r.visibility = 'public'"
        );
        expect(mockQuery.mock.calls[0][1]).toEqual([OTHER_USER_ID, USER_ID]);
    });

    test("pages through discover", async () => {
        const rows = Array.from({ length: 21 }, (_, index) => ({
            ...listRow,
            id: 30 - index,
        }));
        mockQuery.mockResolvedValueOnce({ rows });

        const response = await authenticated(
            request(app).get("/routines/discover").query({ cursor: "31" })
        );

        expect(response.status).toBe(200);
        expect(response.body.routines).toHaveLength(20);
        expect(response.body.has_more).toBe(true);
        expect(response.body.next_cursor).toBe(11);
        expect(mockQuery.mock.calls[0][1]).toEqual([USER_ID, 31, 21]);
    });

    test("shows a routine with its exercises", async () => {
        mockQuery
            .mockResolvedValueOnce({
                rows: [{ ...listRow, copied_from_id: 2 }],
            })
            .mockResolvedValueOnce({
                rows: [
                    {
                        id: 1,
                        position: 0,
                        body_part: "chest",
                        exercise_name: "Bench Press",
                        sets: 4,
                        reps: 8,
                        weight: 60,
                    },
                ],
            })
            .mockResolvedValueOnce({
                rows: [{ id: 2, title: "Original", author: "lee" }],
            });

        const response = await authenticated(request(app).get("/routines/5"));

        expect(response.status).toBe(200);
        expect(response.body.exercises).toHaveLength(1);
        expect(response.body.copied_from).toEqual({
            id: 2,
            title: "Original",
            author: "lee",
        });
    });

    test("hides a private routine from other users", async () => {
        mockQuery.mockResolvedValueOnce({ rows: [] });

        const response = await authenticated(request(app).get("/routines/5"));

        expect(response.status).toBe(404);
        expect(mockQuery.mock.calls[0][1]).toEqual([5, USER_ID]);
    });

    test("only lets the author edit or delete", async () => {
        mockQuery
            .mockResolvedValueOnce({ rows: [] })
            .mockResolvedValueOnce({ rows: [] });

        const edit = await authenticated(
            request(app).patch("/routines/5").send(routineBody)
        );
        const remove = await authenticated(
            request(app).delete("/routines/5")
        );

        expect(edit.status).toBe(404);
        expect(remove.status).toBe(404);
        expect(mockQuery.mock.calls[0][1].slice(0, 2)).toEqual([5, USER_ID]);
        expect(mockQuery.mock.calls[1][1]).toEqual([5, USER_ID]);
    });

    test("copies someone else's public routine", async () => {
        mockQuery
            .mockResolvedValueOnce({
                rows: [{ author_id: OTHER_USER_ID, visibility: "public" }],
            })
            .mockResolvedValueOnce({ rows: [{ id: 12 }] });

        const response = await authenticated(
            request(app).post("/routines/5/copy")
        );

        expect(response.status).toBe(201);
        expect(response.body).toEqual({ id: 12 });
        expect(mockQuery.mock.calls[1][0]).toContain("'private'");
        expect(mockQuery.mock.calls[1][1]).toEqual([5, USER_ID]);
    });

    test("does not copy your own or a private routine", async () => {
        mockQuery
            .mockResolvedValueOnce({
                rows: [{ author_id: USER_ID, visibility: "public" }],
            })
            .mockResolvedValueOnce({
                rows: [{ author_id: OTHER_USER_ID, visibility: "private" }],
            });

        const own = await authenticated(request(app).post("/routines/5/copy"));
        const hidden = await authenticated(
            request(app).post("/routines/6/copy")
        );

        expect(own.status).toBe(400);
        expect(own.body.error).toBe("This routine is already yours");
        expect(hidden.status).toBe(404);
    });

    test("logs a routine as workouts on the given day", async () => {
        mockQuery.mockResolvedValueOnce({
            rows: [{ id: 1 }, { id: 2 }, { id: 3 }],
        });

        const response = await authenticated(
            request(app)
                .post("/routines/5/log")
                .send({ workout_date: "2026-12-14" })
        );

        expect(response.status).toBe(201);
        expect(response.body).toEqual({ logged: 3 });
        expect(mockQuery.mock.calls[0][1]).toEqual([5, USER_ID, "2026-12-14"]);
    });

    test("rejects a badly formatted log date", async () => {
        const response = await authenticated(
            request(app)
                .post("/routines/5/log")
                .send({ workout_date: "14/12/2026" })
        );

        expect(response.status).toBe(400);
        expect(mockQuery).not.toHaveBeenCalled();
    });
});
