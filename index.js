require("dotenv").config();

const express = require("express");
const cors = require("cors");
const { rateLimit } = require("express-rate-limit");

const aiReview = require("./aiReview");

const { pool } = require("./db");
const {
    supabase,
    supabaseAdmin,
} = require("./supabaseClient");

const app = express();

app.use(cors());
app.use(express.json());

app.get("/", (req, res) => {
    res.json({
        message: "Gym Tracker API is running",
    });
});

app.post("/auth/signup", async (req, res) => {
    const { username, email, password } = req.body || {};

    if (typeof username !== "string" || !username.trim()) {
        return res.status(400).json({
            error: "Username is required",
        });
    }

    if (typeof email !== "string" || !email.trim()) {
        return res.status(400).json({
            error: "Email is required",
        });
    }

    if (typeof password !== "string" || password.length < 6) {
        return res.status(400).json({
            error: "Password must contain at least 6 characters",
        });
    }

    try {
        // Check the name first, so a taken name never leaves behind
        // a login account with no profile.
        const taken = await pool.query(
            "SELECT 1 FROM users WHERE LOWER(username) = LOWER($1)",
            [username.trim()]
        );

        if (taken.rows.length > 0) {
            return res.status(409).json({
                error: "That username is already taken",
            });
        }

        const { data, error } = await supabase.auth.signUp({
            email: email.trim(),
            password,
            options: {
                data: {
                    username: username.trim(),
                },
            },
        });

        if (error) {
            return res.status(400).json({
                error: error.message,
            });
        }

        if (!data.user) {
            return res.status(400).json({
                error: "Unable to create account",
            });
        }

        const result = await pool.query(
            `INSERT INTO users (id, username)
       VALUES ($1, $2)
       RETURNING id, username, created_at`,
            [data.user.id, username.trim()]
        );

        res.status(201).json({
            message: data.session
                ? "Account created successfully"
                : "Account created. Check your email to confirm.",
            user: result.rows[0],
            session: data.session,
        });
    } catch (error) {
        // Two people signing up with the same name at the same moment.
        if (error.code === "23505") {
            return res.status(409).json({
                error: "That username is already taken",
            });
        }

        console.error("POST /auth/signup failed:", error.message);

        res.status(500).json({
            error:
                "Unable to complete registration. An Auth account may already have been created.",
        });
    }
});
app.post("/auth/login", async (req, res) => {
    const { email, password } = req.body || {};

    if (typeof email !== "string" || !email.trim()) {
        return res.status(400).json({
            error: "Email is required",
        });
    }

    if (typeof password !== "string" || !password) {
        return res.status(400).json({
            error: "Password is required",
        });
    }

    try {
        const { data, error } = await supabase.auth.signInWithPassword({
            email: email.trim(),
            password,
        });

        if (error) {
            return res.status(401).json({
                error: error.message,
            });
        }

        if (!data.session) {
            return res.status(401).json({
                error: "Unable to create a login session",
            });
        }

        res.json({
            session: data.session,
        });
    } catch (error) {
        console.error("POST /auth/login failed:", error.message);

        res.status(500).json({
            error: "Unable to log in",
        });
    }
});
async function verifySupabaseSession(req, res, next) {
    const auth = req.headers.authorization;

    if (!auth) {
        return res.status(401).json({
            error: "Access token is required",
        });
    }

    const parts = auth.split(" ");

    if (parts.length !== 2 || parts[0] !== "Bearer" || !parts[1]) {
        return res.status(401).json({
            error: "Valid Bearer token is required",
        });
    }

    try {
        const token = parts[1];

        const { data, error } = await supabase.auth.getUser(token);

        if (error || !data.user) {
            return res.status(401).json({
                error: "Invalid or expired access token",
            });
        }

        req.user = {
            userId: data.user.id,
            email: data.user.email,
        };

        next();
    } catch (error) {
        console.error("Session verification failed:", error.message);

        res.status(500).json({
            error: "Unable to verify your session",
        });
    }
}
app.post(
    "/auth/google-profile",
    verifySupabaseSession,
    async (req, res) => {
        try {
            const emailName =
                req.user.email?.split("@")[0] || "user";

            const cleanName = emailName
                .toLowerCase()
                .replace(/[^a-z0-9_]/g, "")
                .slice(0, 20);

            const username =
                `${cleanName || "user"}_${req.user.userId.slice(0, 6)}`;

            const result = await pool.query(
                `INSERT INTO users (id, username)
                 VALUES ($1, $2)
                 ON CONFLICT (id)
                 DO UPDATE SET username = users.username
                 RETURNING id, username, created_at`,
                [req.user.userId, username]
            );

            res.json(result.rows[0]);
        } catch (error) {
            console.error(
                "POST /auth/google-profile failed:",
                error.message
            );

            res.status(500).json({
                error: "Unable to create Google user profile",
            });
        }
    }
);
app.get("/whoami", verifySupabaseSession, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT id, username, bio, avatar_path, created_at
             FROM users
             WHERE id = $1`,
            [req.user.userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                error: "User profile not found",
            });
        }

        res.json({
            id: result.rows[0].id,
            username: result.rows[0].username,
            bio: result.rows[0].bio,
            avatar_url: getAvatarUrl(result.rows[0].avatar_path),
            email: req.user.email,
            created_at: result.rows[0].created_at,
        });
    } catch (error) {
        console.error("GET /whoami failed:", error.message);

        res.status(500).json({
            error: "Unable to load your profile",
        });
    }
});

// The avatars bucket is public, so the URL can be built without a request.
function getAvatarUrl(avatarPath) {
    if (!avatarPath) {
        return null;
    }

    return `${process.env.SUPABASE_URL}/storage/v1/object/public/avatars/${avatarPath}`;
}

function parsePositiveInteger(value, max = 2147483647) {
    const id = Number(value);
    return Number.isInteger(id) && id > 0 && id <= max ? id : null;
}

const workoutBodyParts = [
    "chest",
    "shoulder",
    "arm",
    "leg",
    "core",
    "back",
];

app.post("/workouts", verifySupabaseSession, async (req, res) => {
    const {
        workout_date,
        body_part,
        exercise_name,
        sets,
        reps,
        weight,
    } = req.body || {};

    if (typeof workout_date !== "string" || !workout_date.trim()) {
        return res.status(400).json({
            error: "Workout date is required",
        });
    }

    if (!workoutBodyParts.includes(body_part)) {
        return res.status(400).json({
            error: "Choose a valid body part",
        });
    }

    if (typeof exercise_name !== "string" || !exercise_name.trim()) {
        return res.status(400).json({
            error: "Exercise name is required",
        });
    }

    if (!Number.isInteger(sets) || sets <= 0) {
        return res.status(400).json({
            error: "Sets must be a positive integer",
        });
    }

    if (!Number.isInteger(reps) || reps <= 0) {
        return res.status(400).json({
            error: "Reps must be a positive integer",
        });
    }

    if (
        typeof weight !== "number" ||
        weight < 0 ||
        weight > 99999.99
    ) {
        return res.status(400).json({
            error: "Weight must be a number between 0 and 99999.99",
        });
    }

    try {
        const result = await pool.query(
            `INSERT INTO workouts
         (user_id, workout_date, body_part, exercise_name, sets, reps, weight)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
            [
                req.user.userId,
                workout_date.trim(),
                body_part,
                exercise_name.trim(),
                sets,
                reps,
                weight,
            ]
        );

        res.status(201).json(result.rows[0]);
    } catch (error) {
        if (
            error.code === "22007" ||
            error.code === "22008" ||
            error.code === "22003"
        ) {
            return res.status(400).json({
                error: "Check the workout date and numeric values",
            });
        }

        if (error.code === "23503") {
            return res.status(409).json({
                error: "User profile is missing",
            });
        }

        console.error("POST /workouts failed:", error.message);

        res.status(500).json({
            error: "Unable to create workout",
        });
    }
});

app.get("/workouts", verifySupabaseSession, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT *
       FROM workouts
       WHERE user_id = $1
       ORDER BY workout_date DESC, id DESC`,
            [req.user.userId]
        );

        res.json(result.rows);
    } catch (error) {
        console.error("GET /workouts failed:", error.message);

        res.status(500).json({
            error: "Unable to load workouts",
        });
    }
});

// Without ?exercise: the list of exercises you have logged.
// With ?exercise=Bench Press: one point per day for the progress chart.
app.get("/workouts/progress", verifySupabaseSession, async (req, res) => {
    const exercise = req.query.exercise;

    if (exercise === undefined) {
        try {
            const result = await pool.query(
                `SELECT
                    MIN(exercise_name) AS exercise_name,
                    COUNT(DISTINCT workout_date)::int AS sessions,
                    MAX(workout_date) AS last_date
                 FROM workouts
                 WHERE user_id = $1
                 GROUP BY LOWER(TRIM(exercise_name))
                 ORDER BY MAX(workout_date) DESC, MIN(exercise_name)`,
                [req.user.userId]
            );

            return res.json({ exercises: result.rows });
        } catch (error) {
            console.error("GET /workouts/progress failed:", error.message);

            return res.status(500).json({
                error: "Unable to load your exercises",
            });
        }
    }

    if (typeof exercise !== "string" || !exercise.trim()) {
        return res.status(400).json({
            error: "Choose an exercise",
        });
    }

    try {
        // Several entries of the same exercise on one day become one point.
        // Names are matched without caring about case or extra spaces.
        const result = await pool.query(
            `SELECT
                workout_date AS date,
                MAX(weight)::float8 AS max_weight,
                SUM(sets * reps * weight)::float8 AS volume,
                SUM(sets)::int AS total_sets,
                SUM(sets * reps)::int AS total_reps
             FROM workouts
             WHERE user_id = $1
               AND LOWER(TRIM(exercise_name)) = LOWER(TRIM($2))
             GROUP BY workout_date
             ORDER BY workout_date ASC`,
            [req.user.userId, exercise]
        );

        res.json({
            exercise: exercise.trim(),
            points: result.rows,
        });
    } catch (error) {
        console.error("GET /workouts/progress failed:", error.message);

        res.status(500).json({
            error: "Unable to load progress",
        });
    }
});

app.patch("/workouts/:id", verifySupabaseSession, async (req, res) => {
    const id = parsePositiveInteger(req.params.id);

    if (!id) {
        return res.status(400).json({
            error: "Invalid workout ID",
        });
    }

    const {
        workout_date,
        body_part,
        exercise_name,
        sets,
        reps,
        weight,
    } = req.body || {};

    if (
        workout_date === undefined &&
        body_part === undefined &&
        exercise_name === undefined &&
        sets === undefined &&
        reps === undefined &&
        weight === undefined
    ) {
        return res.status(400).json({
            error: "Provide at least one field to update",
        });
    }

    if (
        workout_date !== undefined &&
        (typeof workout_date !== "string" || !workout_date.trim())
    ) {
        return res.status(400).json({
            error: "Workout date cannot be empty",
        });
    }

    if (
        body_part !== undefined &&
        !workoutBodyParts.includes(body_part)
    ) {
        return res.status(400).json({
            error: "Choose a valid body part",
        });
    }

    if (
        exercise_name !== undefined &&
        (typeof exercise_name !== "string" || !exercise_name.trim())
    ) {
        return res.status(400).json({
            error: "Exercise name cannot be empty",
        });
    }

    if (
        sets !== undefined &&
        (!Number.isInteger(sets) || sets <= 0)
    ) {
        return res.status(400).json({
            error: "Sets must be a positive integer",
        });
    }

    if (
        reps !== undefined &&
        (!Number.isInteger(reps) || reps <= 0)
    ) {
        return res.status(400).json({
            error: "Reps must be a positive integer",
        });
    }

    if (
        weight !== undefined &&
        (typeof weight !== "number" || weight < 0 || weight > 99999.99)
    ) {
        return res.status(400).json({
            error: "Weight must be a number between 0 and 99999.99",
        });
    }

    try {
        const result = await pool.query(
            `UPDATE workouts
       SET workout_date = COALESCE($1, workout_date),
           body_part = COALESCE($2, body_part),
           exercise_name = COALESCE($3, exercise_name),
           sets = COALESCE($4, sets),
           reps = COALESCE($5, reps),
           weight = COALESCE($6, weight)
       WHERE id = $7 AND user_id = $8
       RETURNING *`,
            [
                workout_date === undefined ? null : workout_date.trim(),
                body_part === undefined ? null : body_part,
                exercise_name === undefined ? null : exercise_name.trim(),
                sets,
                reps,
                weight,
                id,
                req.user.userId,
            ]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                error: "Workout not found",
            });
        }

        res.json(result.rows[0]);
    } catch (error) {
        if (
            error.code === "22007" ||
            error.code === "22008" ||
            error.code === "22003"
        ) {
            return res.status(400).json({
                error: "Check the workout date and numeric values",
            });
        }

        console.error("PATCH /workouts failed:", error.message);

        res.status(500).json({
            error: "Unable to update workout",
        });
    }
});

app.delete("/workouts/:id", verifySupabaseSession, async (req, res) => {
    const id = parsePositiveInteger(req.params.id);

    if (!id) {
        return res.status(400).json({
            error: "Invalid workout ID",
        });
    }

    try {
        const result = await pool.query(
            `DELETE FROM workouts
       WHERE id = $1 AND user_id = $2
       RETURNING id`,
            [id, req.user.userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                error: "Workout not found",
            });
        }

        res.json({
            message: "Workout deleted successfully",
            id: result.rows[0].id,
        });
    } catch (error) {
        console.error("DELETE /workouts failed:", error.message);

        res.status(500).json({
            error: "Unable to delete workout",
        });
    }
});
async function addSignedImageUrls(posts) {
    const postsWithImageUrls = [];

    for (const post of posts) {
        let imageUrl = post.image_url;

        if (post.image_path) {
            const {
                data,
                error,
            } = await supabaseAdmin.storage
                .from("post-images")
                .createSignedUrl(
                    post.image_path,
                    60 * 60
                );

            if (error) {
                console.error(
                    "Unable to create signed image URL:",
                    error.message
                );

                imageUrl = null;
            } else {
                imageUrl = data.signedUrl;
            }
        }

        postsWithImageUrls.push({
            ...post,
            image_url: imageUrl,
        });
    }

    return postsWithImageUrls;
}
app.delete(
    "/post-images/cleanup",
    verifySupabaseSession,
    async (req, res) => {
        const { image_path } = req.body || {};

        if (typeof image_path !== "string" || !image_path.trim()) {
            return res.status(400).json({
                error: "Image path is required",
            });
        }

        const cleanImagePath = image_path.trim();
        const userFolder = `${req.user.userId}/`;

        if (!cleanImagePath.startsWith(userFolder)) {
            return res.status(403).json({
                error: "You cannot delete this image",
            });
        }

        try {
            const linkedPost = await pool.query(
                `SELECT id
         FROM posts
         WHERE author_id = $1
           AND image_path = $2
         LIMIT 1`,
                [req.user.userId, cleanImagePath]
            );

            if (linkedPost.rows.length > 0) {
                return res.status(409).json({
                    error: "This image belongs to a post",
                });
            }

            const { error: storageError } = await supabaseAdmin.storage
                .from("post-images")
                .remove([cleanImagePath]);

            if (storageError) {
                console.error("Image cleanup failed:", storageError.message);

                return res.status(502).json({
                    error: "Unable to clean up image",
                });
            }

            res.json({
                message: "Unused image deleted successfully",
            });
        } catch (error) {
            console.error(
                "DELETE /post-images/cleanup failed:",
                error.message
            );

            res.status(500).json({
                error: "Unable to clean up image",
            });
        }
    }
);

app.post("/posts", verifySupabaseSession, async (req, res) => {
    const {
        content,
        visibility = "public",
        image_url,
        image_path,
    } = req.body || {};

    if (typeof content !== "string" || !content.trim()) {
        return res.status(400).json({
            error: "Post content is required",
        });
    }

    if (visibility !== "public" && visibility !== "friends-only") {
        return res.status(400).json({
            error: "Visibility must be public or friends-only",
        });
    }

    if (
        image_url !== undefined &&
        image_url !== null &&
        typeof image_url !== "string"
    ) {
        return res.status(400).json({
            error: "Image URL must be a string",
        });
    }

    if (
        image_path !== undefined &&
        image_path !== null &&
        typeof image_path !== "string"
    ) {
        return res.status(400).json({
            error: "Image path must be a string",
        });
    }

    try {
        const result = await pool.query(
            `INSERT INTO posts
         (author_id, content, visibility, image_url, image_path)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
            [
                req.user.userId,
                content.trim(),
                visibility,
                image_url ? image_url.trim() : null,
                image_path ? image_path.trim() : null,
            ]
        );

        res.status(201).json(result.rows[0]);
    } catch (error) {
        if (error.code === "23503") {
            return res.status(409).json({
                error: "User profile is missing",
            });
        }

        console.error("POST /posts failed:", error.message);

        res.status(500).json({
            error: "Unable to create post",
        });
    }
});


const POSTS_PAGE_SIZE = 20;
const POSTS_MAX_PAGE_SIZE = 50;

app.get("/posts", verifySupabaseSession, async (req, res) => {
    const limit =
        req.query.limit === undefined
            ? POSTS_PAGE_SIZE
            : parsePositiveInteger(req.query.limit, POSTS_MAX_PAGE_SIZE);

    if (!limit) {
        return res.status(400).json({
            error: `Limit must be a whole number from 1 to ${POSTS_MAX_PAGE_SIZE}`,
        });
    }

    const cursor =
        req.query.cursor === undefined
            ? null
            : parsePositiveInteger(req.query.cursor);

    if (req.query.cursor !== undefined && !cursor) {
        return res.status(400).json({
            error: "Invalid cursor",
        });
    }

    const author =
        req.query.author === undefined ? null : req.query.author;

    if (author !== null && !isUuid(author)) {
        return res.status(400).json({
            error: "Invalid author ID",
        });
    }

    try {
        // Ask for one extra row: if it comes back, there is another page.
        const result = await pool.query(
            `SELECT posts.*, users.username AS author, users.avatar_path AS author_avatar_path
       FROM posts

       JOIN users ON users.id = posts.author_id

       LEFT JOIN friendships AS f
         ON f.status = 'accepted'
         AND (
           (f.requester_id = $1 AND f.receiver_id = posts.author_id)
           OR
           (f.receiver_id = $1 AND f.requester_id = posts.author_id)
         )

       WHERE (
            posts.visibility = 'public'
            OR posts.author_id = $1
            OR (
              posts.visibility = 'friends-only'
              AND f.id IS NOT NULL
            )
          )
          AND ($2::uuid IS NULL OR posts.author_id = $2)
          AND (
            $3::integer IS NULL
            OR (posts.created_at, posts.id) < (
              SELECT cursor_post.created_at, cursor_post.id
              FROM posts AS cursor_post
              WHERE cursor_post.id = $3
            )
          )

       GROUP BY posts.id, users.username, users.avatar_path
       ORDER BY posts.created_at DESC, posts.id DESC
       LIMIT $4`,
            [req.user.userId, author, cursor, limit + 1]
        );

        const hasMore = result.rows.length > limit;
        const pageRows = result.rows.slice(0, limit);
        const posts = (await addSignedImageUrls(pageRows)).map(
            ({ author_avatar_path, ...post }) => ({
                ...post,
                author_avatar_url: getAvatarUrl(author_avatar_path),
            })
        );

        res.json({
            posts,
            has_more: hasMore,
            next_cursor: hasMore ? pageRows[pageRows.length - 1].id : null,
        });
    } catch (error) {
        console.error("GET /posts failed:", error.message);

        res.status(500).json({
            error: "Unable to load posts",
        });
    }
});

app.patch("/posts/:id", verifySupabaseSession, async (req, res) => {
    const id = parsePositiveInteger(req.params.id);

    if (!id) {
        return res.status(400).json({
            error: "Invalid post ID",
        });
    }

    const { content, visibility } = req.body || {};

    if (content === undefined && visibility === undefined) {
        return res.status(400).json({
            error: "Provide content or visibility to update",
        });
    }

    if (
        content !== undefined &&
        (typeof content !== "string" || !content.trim())
    ) {
        return res.status(400).json({
            error: "Post content cannot be empty",
        });
    }

    if (
        visibility !== undefined &&
        visibility !== "public" &&
        visibility !== "friends-only"
    ) {
        return res.status(400).json({
            error: "Visibility must be public or friends-only",
        });
    }

    try {
        // author_id in the WHERE means you can only change your own post.
        const result = await pool.query(
            `UPDATE posts
       SET content = COALESCE($1, content),
           visibility = COALESCE($2, visibility)
       WHERE id = $3 AND author_id = $4
       RETURNING id, content, visibility`,
            [
                content === undefined ? null : content.trim(),
                visibility === undefined ? null : visibility,
                id,
                req.user.userId,
            ]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                error: "Post not found",
            });
        }

        res.json(result.rows[0]);
    } catch (error) {
        console.error("PATCH /posts failed:", error.message);

        res.status(500).json({
            error: "Unable to update post",
        });
    }
});

app.delete("/posts/:id", verifySupabaseSession, async (req, res) => {
    const id = parsePositiveInteger(req.params.id);

    if (!id) {
        return res.status(400).json({
            error: "Invalid post ID",
        });
    }

    try {
        const result = await pool.query(
            `DELETE FROM posts
       WHERE id = $1 AND author_id = $2
       RETURNING id, image_path`,
            [id, req.user.userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                error: "Post not found",
            });
        }

        const imagePath = result.rows[0].image_path;

        if (imagePath) {
            const { error: storageError } = await supabaseAdmin.storage
                .from("post-images")
                .remove([imagePath]);

            // The post is already gone, so a leftover image is only logged.
            if (storageError) {
                console.error(
                    "Unable to delete post image:",
                    storageError.message
                );
            }
        }

        res.json({
            message: "Post deleted successfully",
            id: result.rows[0].id,
        });
    } catch (error) {
        console.error("DELETE /posts failed:", error.message);

        res.status(500).json({
            error: "Unable to delete post",
        });
    }
});


const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isUuid(value) {
    return typeof value === "string" && UUID_RE.test(value);
}

app.get("/users", verifySupabaseSession, async (req, res) => {
    const search = req.query.search;

    try {
        let usersResult;

        if (search) {
            usersResult = await pool.query(
                `SELECT id, username, created_at
                 FROM users
                 WHERE id != $1
                   AND username ILIKE $2
                 ORDER BY username ASC`,
                [
                    req.user.userId,
                    `%${search}%`,
                ]
            );
        } else {
            usersResult = await pool.query(
                `SELECT id, username, created_at
                 FROM users
                 WHERE id != $1
                 ORDER BY username ASC`,
                [req.user.userId]
            );
        }

        const friendshipsResult = await pool.query(
            `SELECT
                id,
                requester_id,
                receiver_id,
                status
             FROM friendships
             WHERE requester_id = $1
                OR receiver_id = $1`,
            [req.user.userId]
        );

        for (const user of usersResult.rows) {
            user.friendship_status = "none";

            for (const friendship of friendshipsResult.rows) {
                const sentByCurrentUser =
                    friendship.requester_id === req.user.userId &&
                    friendship.receiver_id === user.id;

                const receivedByCurrentUser =
                    friendship.requester_id === user.id &&
                    friendship.receiver_id === req.user.userId;

                if (sentByCurrentUser || receivedByCurrentUser) {
                    if (friendship.status === "accepted") {
                        user.friendship_status = "friends";
                    } else if (sentByCurrentUser) {
                        user.friendship_status = "request-sent";
                    } else {
                        user.friendship_status =
                            "request-received";
                    }

                    break;
                }
            }
        }

        res.json(usersResult.rows);
    } catch (error) {
        console.error("GET /users failed:", error.message);
        res.status(500).json({
            error: "Unable to load users",
        });
    }
});

const USERNAME_RE = /^[A-Za-z0-9_.]{3,30}$/;
const BIO_MAX_LENGTH = 160;

app.patch("/me", verifySupabaseSession, async (req, res) => {
    const { username, bio, avatar_path } = req.body || {};
    const userId = req.user.userId;

    if (
        username === undefined &&
        bio === undefined &&
        avatar_path === undefined
    ) {
        return res.status(400).json({
            error: "Provide username, bio or avatar to update",
        });
    }

    if (
        username !== undefined &&
        (typeof username !== "string" || !USERNAME_RE.test(username.trim()))
    ) {
        return res.status(400).json({
            error: "Username must be 3 to 30 letters, numbers, _ or .",
        });
    }

    if (
        bio !== undefined &&
        (typeof bio !== "string" || bio.trim().length > BIO_MAX_LENGTH)
    ) {
        return res.status(400).json({
            error: `Bio must be text of at most ${BIO_MAX_LENGTH} characters`,
        });
    }

    // null removes the avatar; a string must be a file in your own folder.
    if (
        avatar_path !== undefined &&
        avatar_path !== null &&
        (typeof avatar_path !== "string" ||
            !avatar_path.startsWith(`${userId}/`) ||
            avatar_path.includes(".."))
    ) {
        return res.status(400).json({
            error: "Invalid avatar image",
        });
    }

    // Only the fields that were sent are updated.
    const updates = [];
    const values = [];

    if (username !== undefined) {
        values.push(username.trim());
        updates.push(`username = $${values.length}`);
    }

    if (bio !== undefined) {
        values.push(bio.trim());
        updates.push(`bio = $${values.length}`);
    }

    if (avatar_path !== undefined) {
        values.push(avatar_path);
        updates.push(`avatar_path = $${values.length}`);
    }

    values.push(userId);

    try {
        const previous = await pool.query(
            "SELECT avatar_path FROM users WHERE id = $1",
            [userId]
        );

        if (previous.rows.length === 0) {
            return res.status(404).json({
                error: "User profile not found",
            });
        }

        const result = await pool.query(
            `UPDATE users
             SET ${updates.join(", ")}
             WHERE id = $${values.length}
             RETURNING id, username, bio, avatar_path, created_at`,
            values
        );

        const oldAvatarPath = previous.rows[0].avatar_path;

        // Remove the old avatar file once the new one is saved.
        if (
            avatar_path !== undefined &&
            oldAvatarPath &&
            oldAvatarPath !== avatar_path
        ) {
            const { error: storageError } = await supabaseAdmin.storage
                .from("avatars")
                .remove([oldAvatarPath]);

            if (storageError) {
                console.error(
                    "Unable to delete old avatar:",
                    storageError.message
                );
            }
        }

        const user = result.rows[0];

        res.json({
            id: user.id,
            username: user.username,
            bio: user.bio,
            avatar_url: getAvatarUrl(user.avatar_path),
            created_at: user.created_at,
        });
    } catch (error) {
        if (error.code === "23505") {
            return res.status(409).json({
                error: "That username is already taken",
            });
        }

        console.error("PATCH /me failed:", error.message);

        res.status(500).json({
            error: "Unable to update your profile",
        });
    }
});

app.get("/users/:id", verifySupabaseSession, async (req, res) => {
    const id = req.params.id;

    if (!isUuid(id)) {
        return res.status(400).json({
            error: "Invalid user ID",
        });
    }

    try {
        const result = await pool.query(
            `SELECT
                u.id,
                u.username,
                u.bio,
                u.avatar_path,
                u.created_at,
                (SELECT COUNT(*)::int FROM follows
                 WHERE following_id = u.id) AS followers_count,
                (SELECT COUNT(*)::int FROM follows
                 WHERE follower_id = u.id) AS following_count,
                EXISTS (
                    SELECT 1 FROM follows
                    WHERE follower_id = $2 AND following_id = u.id
                ) AS is_following,
                EXISTS (
                    SELECT 1 FROM follows
                    WHERE follower_id = u.id AND following_id = $2
                ) AS follows_you,
                (
                    SELECT CASE
                        WHEN f.status = 'accepted' THEN 'friends'
                        WHEN f.requester_id = $2 THEN 'request-sent'
                        ELSE 'request-received'
                    END
                    FROM friendships AS f
                    WHERE (f.requester_id = $2 AND f.receiver_id = u.id)
                       OR (f.requester_id = u.id AND f.receiver_id = $2)
                    LIMIT 1
                ) AS friendship_status
             FROM users AS u
             WHERE u.id = $1`,
            [id, req.user.userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                error: "User not found",
            });
        }

        const { avatar_path, ...user } = result.rows[0];

        res.json({
            ...user,
            avatar_url: getAvatarUrl(avatar_path),
            friendship_status: user.friendship_status || "none",
            is_me: user.id === req.user.userId,
        });
    } catch (error) {
        console.error("GET /users/:id failed:", error.message);

        res.status(500).json({
            error: "Unable to load this profile",
        });
    }
});

async function countFollowers(userId) {
    const result = await pool.query(
        "SELECT COUNT(*)::int AS count FROM follows WHERE following_id = $1",
        [userId]
    );

    return result.rows[0].count;
}

app.post("/users/:id/follow", verifySupabaseSession, async (req, res) => {
    const id = req.params.id;

    if (!isUuid(id)) {
        return res.status(400).json({
            error: "Invalid user ID",
        });
    }

    if (id === req.user.userId) {
        return res.status(400).json({
            error: "You cannot follow yourself",
        });
    }

    try {
        // Following twice is harmless: the second insert does nothing.
        await pool.query(
            `INSERT INTO follows (follower_id, following_id)
             VALUES ($1, $2)
             ON CONFLICT DO NOTHING`,
            [req.user.userId, id]
        );

        res.status(201).json({
            is_following: true,
            followers_count: await countFollowers(id),
        });
    } catch (error) {
        if (error.code === "23503") {
            return res.status(404).json({
                error: "User not found",
            });
        }

        console.error("POST /users/:id/follow failed:", error.message);

        res.status(500).json({
            error: "Unable to follow this user",
        });
    }
});

app.delete("/users/:id/follow", verifySupabaseSession, async (req, res) => {
    const id = req.params.id;

    if (!isUuid(id)) {
        return res.status(400).json({
            error: "Invalid user ID",
        });
    }

    try {
        await pool.query(
            `DELETE FROM follows
             WHERE follower_id = $1 AND following_id = $2`,
            [req.user.userId, id]
        );

        res.json({
            is_following: false,
            followers_count: await countFollowers(id),
        });
    } catch (error) {
        console.error("DELETE /users/:id/follow failed:", error.message);

        res.status(500).json({
            error: "Unable to unfollow this user",
        });
    }
});

app.post(
    "/friend-requests",
    verifySupabaseSession,
    async (req, res) => {
        const { receiver_id } = req.body || {};

        if (!isUuid(receiver_id)) {
            return res.status(400).json({
                error: "Valid receiver ID is required",
            });
        }

        if (receiver_id === req.user.userId) {
            return res.status(400).json({
                error:
                    "You cannot send a friend request to yourself",
            });
        }

        try {
            const userResult = await pool.query(
                `SELECT id, username
                 FROM users
                 WHERE id = $1`,
                [receiver_id]
            );

            if (userResult.rows.length === 0) {
                return res.status(404).json({
                    error: "User not found",
                });
            }

            const existingResult = await pool.query(
                `SELECT
                    id,
                    requester_id,
                    receiver_id,
                    status
                 FROM friendships
                 WHERE (
                    requester_id = $1
                    AND receiver_id = $2
                 )
                 OR (
                    requester_id = $2
                    AND receiver_id = $1
                 )`,
                [
                    req.user.userId,
                    receiver_id,
                ]
            );

            if (existingResult.rows.length > 0) {
                const existing = existingResult.rows[0];

                if (existing.status === "accepted") {
                    return res.status(409).json({
                        error: "You are already friends",
                    });
                }

                if (
                    existing.requester_id ===
                    req.user.userId
                ) {
                    return res.status(409).json({
                        error: "Friend request already sent",
                    });
                }

                return res.status(409).json({
                    error:
                        "This user has already sent you a friend request",
                });
            }

            const result = await pool.query(
                `INSERT INTO friendships
                    (requester_id, receiver_id, status)
                 VALUES ($1, $2, $3)
                 RETURNING *`,
                [
                    req.user.userId,
                    receiver_id,
                    "pending",
                ]
            );

            res.status(201).json(result.rows[0]);
        } catch (error) {
            if (error.code === "23505") {
                return res.status(409).json({
                    error: "Friend request already exists",
                });
            }

            if (error.code === "23503") {
                return res.status(404).json({
                    error: "User not found",
                });
            }

            console.error(
                "POST /friend-requests failed:",
                error.message
            );
            res.status(500).json({
                error: "Unable to send friend request",
            });
        }
    }
);

app.get(
    "/friend-requests",
    verifySupabaseSession,
    async (req, res) => {
        try {
            const result = await pool.query(
                `SELECT
                    friendships.id,
                    friendships.requester_id,
                    friendships.receiver_id,
                    friendships.status,
                    friendships.created_at,
                    users.username AS requester_username

                 FROM friendships

                 JOIN users
                   ON users.id =
                      friendships.requester_id

                 WHERE friendships.receiver_id = $1
                   AND friendships.status = $2

                 ORDER BY friendships.created_at DESC`,
                [
                    req.user.userId,
                    "pending",
                ]
            );

            res.json(result.rows);
        } catch (error) {
            console.error(
                "GET /friend-requests failed:",
                error.message
            );

            res.status(500).json({
                error: "Unable to load friend requests",
            });
        }
    }
);

app.patch(
    "/friend-requests/:id/accept",
    verifySupabaseSession,
    async (req, res) => {
        const id = parsePositiveInteger(req.params.id);

        if (!id) {
            return res.status(400).json({
                error: "Invalid friend request ID",
            });
        }

        try {
            const result = await pool.query(
                `UPDATE friendships
                 SET status = $1
                 WHERE id = $2
                   AND receiver_id = $3
                   AND status = $4
                 RETURNING *`,
                [
                    "accepted",
                    id,
                    req.user.userId,
                    "pending",
                ]
            );

            if (result.rows.length === 0) {
                return res.status(404).json({
                    error:
                        "Pending friend request not found",
                });
            }

            res.json(result.rows[0]);
        } catch (error) {
            console.error(
                "PATCH /friend-requests/:id/accept failed:",
                error.message
            );

            res.status(500).json({
                error: "Unable to accept friend request",
            });
        }
    }
);

app.get("/friends", verifySupabaseSession, async (req, res) => {
    try {
        const sentResult = await pool.query(
            `SELECT
                users.id,
                users.username,
                friendships.created_at
                    AS friendship_created_at

             FROM friendships

             JOIN users
               ON users.id = friendships.receiver_id

             WHERE friendships.requester_id = $1
               AND friendships.status = $2`,
            [
                req.user.userId,
                "accepted",
            ]
        );

        const receivedResult = await pool.query(
            `SELECT
                users.id,
                users.username,
                friendships.created_at
                    AS friendship_created_at

             FROM friendships

             JOIN users
               ON users.id = friendships.requester_id

             WHERE friendships.receiver_id = $1
               AND friendships.status = $2`,
            [
                req.user.userId,
                "accepted",
            ]
        );

        const friends = [
            ...sentResult.rows,
            ...receivedResult.rows,
        ];

        res.json(friends);
    } catch (error) {
        console.error("GET /friends failed:", error.message);

        res.status(500).json({
            error: "Unable to load friends",
        });
    }
});
app.get(
    "/exercise-suggestions",
    verifySupabaseSession,
    async (req, res) => {
        const { name, muscle, type, difficulty } = req.query;

        if (!name && !muscle && !type && !difficulty) {
            return res.status(400).json({
                error: "Provide name, muscle, type, or difficulty",
            });
        }

        if (name !== undefined && typeof name !== "string") {
            return res.status(400).json({
                error: "Exercise name must be a string",
            });
        }

        if (muscle !== undefined && typeof muscle !== "string") {
            return res.status(400).json({
                error: "Muscle must be a string",
            });
        }

        if (type !== undefined && typeof type !== "string") {
            return res.status(400).json({
                error: "Exercise type must be a string",
            });
        }

        if (
            difficulty !== undefined &&
            typeof difficulty !== "string"
        ) {
            return res.status(400).json({
                error: "Difficulty must be a string",
            });
        }

        if (!process.env.API_NINJAS_KEY) {
            return res.status(500).json({
                error: "Exercise API key is missing",
            });
        }

        const filters = [];

        if (name && name.trim()) {
            filters.push(`name=${name.trim()}`);
        }

        if (muscle && muscle.trim()) {
            filters.push(`muscle=${muscle.trim()}`);
        }

        if (type && type.trim()) {
            filters.push(`type=${type.trim()}`);
        }

        if (difficulty && difficulty.trim()) {
            filters.push(`difficulty=${difficulty.trim()}`);
        }

        if (filters.length === 0) {
            return res.status(400).json({
                error: "Search value cannot be empty",
            });
        }

        const apiUrl =
            "https://api.api-ninjas.com/v1/exercises?" +
            filters.join("&");

        try {
            const response = await fetch(apiUrl, {
                headers: {
                    "X-Api-Key": process.env.API_NINJAS_KEY,
                },
            });

            if (!response.ok) {
                return res.status(502).json({
                    error: "Exercise service is unavailable",
                });
            }

            const exercises = await response.json();

            res.json(exercises);
        } catch (error) {
            console.error(
                "GET /exercise-suggestions failed:",
                error.message
            );

            res.status(502).json({
                error: "Unable to load exercise suggestions",
            });
        }
    }
);
let freeExerciseCache = null;

app.get(
    "/exercise-images",
    verifySupabaseSession,
    async (req, res) => {
        const {
            name,
            muscle,
            type,
            difficulty,
        } = req.query;

        if (!name && !muscle && !type && !difficulty) {
            return res.status(400).json({
                error:
                    "Provide name, muscle, type, or difficulty",
            });
        }

        try {
            if (!freeExerciseCache) {
                const response = await fetch(
                    "https://raw.githubusercontent.com/yuhonas/free-exercise-db/main/dist/exercises.json"
                );

                if (!response.ok) {
                    return res.status(502).json({
                        error:
                            "Exercise image service is unavailable",
                    });
                }

                freeExerciseCache =
                    await response.json();
            }

            const searchName = name
                ? name.trim().toLowerCase()
                : "";

            const searchMuscle = muscle
                ? muscle
                    .trim()
                    .toLowerCase()
                    .split("_")
                    .join(" ")
                : "";

            const searchType = type
                ? type
                    .trim()
                    .toLowerCase()
                    .split("_")
                    .join(" ")
                : "";

            const searchDifficulty = difficulty
                ? difficulty.trim().toLowerCase()
                : "";

            const results = freeExerciseCache
                .filter((exercise) => {
                    const exerciseName =
                        exercise.name.toLowerCase();

                    const primaryMuscles =
                        exercise.primaryMuscles || [];

                    const secondaryMuscles =
                        exercise.secondaryMuscles || [];

                    const allMuscles = [
                        ...primaryMuscles,
                        ...secondaryMuscles,
                    ].map((item) =>
                        item.toLowerCase()
                    );

                    const nameMatches =
                        !searchName ||
                        exerciseName.includes(
                            searchName
                        );

                    const muscleMatches =
                        !searchMuscle ||
                        allMuscles.includes(
                            searchMuscle
                        );

                    const typeMatches =
                        !searchType ||
                        exercise.category ===
                        searchType;

                    const difficultyMatches =
                        !searchDifficulty ||
                        exercise.level ===
                        searchDifficulty;

                    return (
                        nameMatches &&
                        muscleMatches &&
                        typeMatches &&
                        difficultyMatches
                    );
                })
                .slice(0, 8)
                .map((exercise) => {
                    const imageUrls =
                        exercise.images.map(
                            (imagePath) =>
                                "https://raw.githubusercontent.com/yuhonas/free-exercise-db/main/exercises/" +
                                imagePath
                        );

                    return {
                        id: exercise.id,
                        name: exercise.name,
                        level: exercise.level,
                        equipment:
                            exercise.equipment,
                        category:
                            exercise.category,
                        primaryMuscles:
                            exercise.primaryMuscles,
                        instructions:
                            exercise.instructions,
                        images: imageUrls,
                    };
                });

            res.json(results);
        } catch (error) {
            console.error(
                "GET /exercise-images failed:",
                error.message
            );

            res.status(502).json({
                error:
                    "Unable to load exercise images",
            });
        }
    }
);
function findFoodNutrient(food, nutrientNames) {
    const nutrients = food.foodNutrients || [];

    const nutrient = nutrients.find((item) =>
        nutrientNames.includes(item.nutrientName)
    );

    if (!nutrient) {
        return {
            value: 0,
            unit: "",
        };
    }

    return {
        value: nutrient.value || 0,
        unit: nutrient.unitName || "",
    };
}

function createIngredientImageUrl(foodName) {
    const imageName = foodName
        .trim()
        .toLowerCase()
        .split(" ")
        .join("_");

    return (
        "https://www.themealdb.com/images/ingredients/" +
        encodeURIComponent(imageName) +
        ".png"
    );
}

app.get(
    "/food-calories",
    verifySupabaseSession,
    async (req, res) => {
        const query = req.query.query;

        if (typeof query !== "string" || !query.trim()) {
            return res.status(400).json({
                error: "Food search is required",
            });
        }

        if (!process.env.USDA_API_KEY) {
            return res.status(500).json({
                error: "USDA API key is missing",
            });
        }

        const cleanQuery = query.trim();

        const apiUrl =
            "https://api.nal.usda.gov/fdc/v1/foods/search" +
            "?api_key=" +
            encodeURIComponent(process.env.USDA_API_KEY) +
            "&query=" +
            encodeURIComponent(cleanQuery) +
            "&pageSize=12";

        try {
            const response = await fetch(apiUrl);

            if (!response.ok) {
                return res.status(502).json({
                    error: "Food nutrition service is unavailable",
                });
            }

            const data = await response.json();

            const foods = (data.foods || []).map((food) => {
                const calories = findFoodNutrient(food, [
                    "Energy",
                ]);

                const protein = findFoodNutrient(food, [
                    "Protein",
                ]);

                const carbohydrates = findFoodNutrient(food, [
                    "Carbohydrate, by difference",
                ]);

                const fat = findFoodNutrient(food, [
                    "Total lipid (fat)",
                ]);

                return {
                    id: food.fdcId,
                    name: food.description,
                    brand: food.brandOwner || null,
                    serving_size: food.servingSize || 100,
                    serving_unit: food.servingSizeUnit || "g",

                    calories: calories.value,
                    calories_unit: calories.unit,

                    protein: protein.value,
                    protein_unit: protein.unit,

                    carbohydrates: carbohydrates.value,
                    carbohydrates_unit:
                        carbohydrates.unit,

                    fat: fat.value,
                    fat_unit: fat.unit,

                    image_url:
                        createIngredientImageUrl(
                            cleanQuery
                        ),
                };
            });

            res.json(foods);
        } catch (error) {
            console.error(
                "GET /food-calories failed:",
                error.message
            );

            res.status(502).json({
                error: "Unable to load food nutrition",
            });
        }
    }
);

function createIngredientList(meal) {
    const ingredients = [];

    for (let number = 1; number <= 20; number++) {
        const ingredient =
            meal[`strIngredient${number}`];

        const measure =
            meal[`strMeasure${number}`];

        if (ingredient && ingredient.trim()) {
            ingredients.push({
                name: ingredient.trim(),
                measure: measure
                    ? measure.trim()
                    : "",
            });
        }
    }

    return ingredients;
}

app.get(
    "/meal-ideas",
    verifySupabaseSession,
    async (req, res) => {
        const search = req.query.search;

        if (
            typeof search !== "string" ||
            !search.trim()
        ) {
            return res.status(400).json({
                error: "Meal search is required",
            });
        }

        const apiUrl =
            "https://www.themealdb.com/api/json/v1/1/search.php?s=" +
            encodeURIComponent(search.trim());

        try {
            const response = await fetch(apiUrl);

            if (!response.ok) {
                return res.status(502).json({
                    error: "Meal service is unavailable",
                });
            }

            const data = await response.json();

            const meals = (data.meals || []).map(
                (meal) => ({
                    id: meal.idMeal,
                    name: meal.strMeal,
                    category: meal.strCategory,
                    country: meal.strArea,
                    image_url: meal.strMealThumb,
                    instructions:
                        meal.strInstructions,
                    video_url:
                        meal.strYoutube || null,
                    ingredients:
                        createIngredientList(meal),
                })
            );

            res.json(meals);
        } catch (error) {
            console.error(
                "GET /meal-ideas failed:",
                error.message
            );

            res.status(502).json({
                error: "Unable to load meal ideas",
            });
        }
    }
);

// ---------- Routines: shareable workout plans ----------

const ROUTINE_MAX_EXERCISES = 20;
const ROUTINES_PAGE_SIZE = 20;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Columns shared by every list of routines.
const ROUTINE_LIST_SELECT = `
    SELECT
        r.id,
        r.title,
        r.description,
        r.visibility,
        r.author_id,
        u.username AS author,
        u.avatar_path AS author_avatar_path,
        r.copy_count,
        r.copied_from_id,
        r.created_at,
        (SELECT COUNT(*)::int FROM routine_exercises AS e
         WHERE e.routine_id = r.id) AS exercise_count,
        (SELECT COALESCE(ARRAY_AGG(DISTINCT e.body_part), '{}')
         FROM routine_exercises AS e
         WHERE e.routine_id = r.id) AS body_parts
    FROM routines AS r
    JOIN users AS u ON u.id = r.author_id`;

function toRoutine({ author_avatar_path, ...routine }, userId) {
    return {
        ...routine,
        author_avatar_url: getAvatarUrl(author_avatar_path),
        is_mine: routine.author_id === userId,
    };
}

// Checks the body of POST and PATCH /routines.
// Returns { error } or { value } with cleaned-up fields.
function validateRoutine(body) {
    const { title, description = "", visibility = "public", exercises } =
        body || {};

    if (
        typeof title !== "string" ||
        !title.trim() ||
        title.trim().length > 80
    ) {
        return { error: "Title must be 1 to 80 characters" };
    }

    if (typeof description !== "string" || description.trim().length > 500) {
        return { error: "Description must be at most 500 characters" };
    }

    if (!["public", "private"].includes(visibility)) {
        return { error: "Visibility must be public or private" };
    }

    if (
        !Array.isArray(exercises) ||
        exercises.length === 0 ||
        exercises.length > ROUTINE_MAX_EXERCISES
    ) {
        return {
            error: `Add 1 to ${ROUTINE_MAX_EXERCISES} exercises`,
        };
    }

    const cleaned = [];

    for (const [index, exercise] of exercises.entries()) {
        const row = `Exercise ${index + 1}`;
        const { body_part, exercise_name, sets, reps, weight = 0 } =
            exercise || {};

        if (!workoutBodyParts.includes(body_part)) {
            return { error: `${row}: choose a valid body part` };
        }

        if (typeof exercise_name !== "string" || !exercise_name.trim()) {
            return { error: `${row}: name is required` };
        }

        if (!Number.isInteger(sets) || sets <= 0) {
            return { error: `${row}: sets must be a positive integer` };
        }

        if (!Number.isInteger(reps) || reps <= 0) {
            return { error: `${row}: reps must be a positive integer` };
        }

        if (typeof weight !== "number" || weight < 0 || weight > 99999.99) {
            return {
                error: `${row}: weight must be between 0 and 99999.99`,
            };
        }

        cleaned.push({
            body_part,
            exercise_name: exercise_name.trim(),
            sets,
            reps,
            weight,
        });
    }

    return {
        value: {
            title: title.trim(),
            description: description.trim(),
            visibility,
            exercises: cleaned,
        },
    };
}

// Inserts the exercises from a JSON array, keeping their order.
const INSERT_ROUTINE_EXERCISES = `
    INSERT INTO routine_exercises
        (routine_id, position, body_part, exercise_name, sets, reps, weight)
    SELECT
        saved.id,
        item.ord - 1,
        item.value->>'body_part',
        item.value->>'exercise_name',
        (item.value->>'sets')::int,
        (item.value->>'reps')::int,
        (item.value->>'weight')::numeric
    FROM saved,
         JSONB_ARRAY_ELEMENTS($EXERCISES::jsonb)
            WITH ORDINALITY AS item(value, ord)`;

// Your routines, or another user's public routines with ?author=<id>.
app.get("/routines", verifySupabaseSession, async (req, res) => {
    const userId = req.user.userId;
    const author = req.query.author || userId;

    if (!isUuid(author)) {
        return res.status(400).json({
            error: "Invalid author ID",
        });
    }

    try {
        const result = await pool.query(
            `${ROUTINE_LIST_SELECT}
             WHERE r.author_id = $1
               AND (r.author_id = $2 OR r.visibility = 'public')
             ORDER BY r.created_at DESC, r.id DESC
             LIMIT 100`,
            [author, userId]
        );

        res.json({
            routines: result.rows.map((row) => toRoutine(row, userId)),
        });
    } catch (error) {
        console.error("GET /routines failed:", error.message);

        res.status(500).json({
            error: "Unable to load routines",
        });
    }
});

// Public routines from other people, newest first, 20 per page.
app.get("/routines/discover", verifySupabaseSession, async (req, res) => {
    const userId = req.user.userId;
    let cursor = null;

    if (req.query.cursor !== undefined) {
        cursor = parsePositiveInteger(req.query.cursor);

        if (!cursor) {
            return res.status(400).json({
                error: "Invalid cursor",
            });
        }
    }

    try {
        const result = await pool.query(
            `${ROUTINE_LIST_SELECT}
             WHERE r.visibility = 'public'
               AND r.author_id <> $1
               AND ($2::int IS NULL OR r.id < $2)
             ORDER BY r.id DESC
             LIMIT $3`,
            [userId, cursor, ROUTINES_PAGE_SIZE + 1]
        );

        const hasMore = result.rows.length > ROUTINES_PAGE_SIZE;
        const routines = result.rows
            .slice(0, ROUTINES_PAGE_SIZE)
            .map((row) => toRoutine(row, userId));

        res.json({
            routines,
            has_more: hasMore,
            next_cursor: hasMore ? routines[routines.length - 1].id : null,
        });
    } catch (error) {
        console.error("GET /routines/discover failed:", error.message);

        res.status(500).json({
            error: "Unable to load routines",
        });
    }
});

app.get("/routines/:id", verifySupabaseSession, async (req, res) => {
    const id = parsePositiveInteger(req.params.id);
    const userId = req.user.userId;

    if (!id) {
        return res.status(400).json({
            error: "Invalid routine ID",
        });
    }

    try {
        // A private routine is only visible to its author.
        const result = await pool.query(
            `${ROUTINE_LIST_SELECT}
             WHERE r.id = $1
               AND (r.author_id = $2 OR r.visibility = 'public')`,
            [id, userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                error: "Routine not found",
            });
        }

        const routine = toRoutine(result.rows[0], userId);

        const [exercises, source] = await Promise.all([
            pool.query(
                `SELECT id, position, body_part, exercise_name, sets, reps,
                        weight::float8 AS weight
                 FROM routine_exercises
                 WHERE routine_id = $1
                 ORDER BY position`,
                [id]
            ),
            routine.copied_from_id
                ? pool.query(
                      `SELECT r.id, r.title, u.username AS author
                       FROM routines AS r
                       JOIN users AS u ON u.id = r.author_id
                       WHERE r.id = $1
                         AND (r.author_id = $2 OR r.visibility = 'public')`,
                      [routine.copied_from_id, userId]
                  )
                : Promise.resolve({ rows: [] }),
        ]);

        res.json({
            ...routine,
            copied_from: source.rows[0] || null,
            exercises: exercises.rows,
        });
    } catch (error) {
        console.error("GET /routines/:id failed:", error.message);

        res.status(500).json({
            error: "Unable to load this routine",
        });
    }
});

app.post("/routines", verifySupabaseSession, async (req, res) => {
    const { error, value } = validateRoutine(req.body);

    if (error) {
        return res.status(400).json({ error });
    }

    try {
        // One statement, so the routine and its exercises are saved together.
        const result = await pool.query(
            `WITH saved AS (
                INSERT INTO routines (author_id, title, description, visibility)
                VALUES ($1, $2, $3, $4)
                RETURNING id
             ),
             added AS (${INSERT_ROUTINE_EXERCISES.replace("$EXERCISES", "$5")})
             SELECT id FROM saved`,
            [
                req.user.userId,
                value.title,
                value.description,
                value.visibility,
                JSON.stringify(value.exercises),
            ]
        );

        res.status(201).json({ id: result.rows[0].id });
    } catch (requestError) {
        console.error("POST /routines failed:", requestError.message);

        res.status(500).json({
            error: "Unable to save this routine",
        });
    }
});

// Replaces the title, settings and the whole exercise list.
app.patch("/routines/:id", verifySupabaseSession, async (req, res) => {
    const id = parsePositiveInteger(req.params.id);

    if (!id) {
        return res.status(400).json({
            error: "Invalid routine ID",
        });
    }

    const { error, value } = validateRoutine(req.body);

    if (error) {
        return res.status(400).json({ error });
    }

    try {
        const result = await pool.query(
            `WITH saved AS (
                UPDATE routines
                SET title = $3, description = $4, visibility = $5,
                    updated_at = NOW()
                WHERE id = $1 AND author_id = $2
                RETURNING id
             ),
             removed AS (
                DELETE FROM routine_exercises
                WHERE routine_id IN (SELECT id FROM saved)
             ),
             added AS (${INSERT_ROUTINE_EXERCISES.replace("$EXERCISES", "$6")})
             SELECT id FROM saved`,
            [
                id,
                req.user.userId,
                value.title,
                value.description,
                value.visibility,
                JSON.stringify(value.exercises),
            ]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                error: "Routine not found",
            });
        }

        res.json({ id });
    } catch (requestError) {
        console.error("PATCH /routines/:id failed:", requestError.message);

        res.status(500).json({
            error: "Unable to update this routine",
        });
    }
});

app.delete("/routines/:id", verifySupabaseSession, async (req, res) => {
    const id = parsePositiveInteger(req.params.id);

    if (!id) {
        return res.status(400).json({
            error: "Invalid routine ID",
        });
    }

    try {
        const result = await pool.query(
            `DELETE FROM routines
             WHERE id = $1 AND author_id = $2
             RETURNING id`,
            [id, req.user.userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                error: "Routine not found",
            });
        }

        res.json({ id });
    } catch (error) {
        console.error("DELETE /routines/:id failed:", error.message);

        res.status(500).json({
            error: "Unable to delete this routine",
        });
    }
});

// Copies someone else's public routine into your own (private) routines.
app.post("/routines/:id/copy", verifySupabaseSession, async (req, res) => {
    const id = parsePositiveInteger(req.params.id);
    const userId = req.user.userId;

    if (!id) {
        return res.status(400).json({
            error: "Invalid routine ID",
        });
    }

    try {
        const source = await pool.query(
            "SELECT author_id, visibility FROM routines WHERE id = $1",
            [id]
        );
        const original = source.rows[0];

        if (
            !original ||
            (original.visibility !== "public" && original.author_id !== userId)
        ) {
            return res.status(404).json({
                error: "Routine not found",
            });
        }

        if (original.author_id === userId) {
            return res.status(400).json({
                error: "This routine is already yours",
            });
        }

        const result = await pool.query(
            `WITH saved AS (
                INSERT INTO routines
                    (author_id, title, description, visibility, copied_from_id)
                SELECT $2, title, description, 'private', id
                FROM routines
                WHERE id = $1 AND visibility = 'public'
                RETURNING id
             ),
             added AS (
                INSERT INTO routine_exercises
                    (routine_id, position, body_part, exercise_name,
                     sets, reps, weight)
                SELECT saved.id, e.position, e.body_part, e.exercise_name,
                       e.sets, e.reps, e.weight
                FROM saved, routine_exercises AS e
                WHERE e.routine_id = $1
             ),
             counted AS (
                UPDATE routines
                SET copy_count = copy_count + 1
                WHERE id = $1 AND EXISTS (SELECT 1 FROM saved)
             )
             SELECT id FROM saved`,
            [id, userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                error: "Routine not found",
            });
        }

        res.status(201).json({ id: result.rows[0].id });
    } catch (error) {
        console.error("POST /routines/:id/copy failed:", error.message);

        res.status(500).json({
            error: "Unable to copy this routine",
        });
    }
});

// Logs every exercise in the routine as a workout on one day.
app.post("/routines/:id/log", verifySupabaseSession, async (req, res) => {
    const id = parsePositiveInteger(req.params.id);
    const workoutDate = req.body?.workout_date;

    if (!id) {
        return res.status(400).json({
            error: "Invalid routine ID",
        });
    }

    // The browser sends its own date, so "today" matches the user's time zone.
    if (
        workoutDate !== undefined &&
        (typeof workoutDate !== "string" || !DATE_RE.test(workoutDate))
    ) {
        return res.status(400).json({
            error: "Workout date must look like 2026-12-31",
        });
    }

    try {
        const result = await pool.query(
            `INSERT INTO workouts
                (user_id, workout_date, body_part, exercise_name,
                 sets, reps, weight)
             SELECT $2, COALESCE($3::date, CURRENT_DATE), e.body_part,
                    e.exercise_name, e.sets, e.reps, e.weight
             FROM routine_exercises AS e
             JOIN routines AS r ON r.id = e.routine_id
             WHERE r.id = $1
               AND (r.author_id = $2 OR r.visibility = 'public')
             ORDER BY e.position
             RETURNING id`,
            [id, req.user.userId, workoutDate || null]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                error: "Routine not found",
            });
        }

        res.status(201).json({ logged: result.rows.length });
    } catch (error) {
        if (error.code === "22008" || error.code === "22007") {
            return res.status(400).json({
                error: "Workout date is not a real date",
            });
        }

        console.error("POST /routines/:id/log failed:", error.message);

        res.status(500).json({
            error: "Unable to log this routine",
        });
    }
});

// AI weekly review (Mission 12 Chapter 10 + 11).
// The server works out the facts, Groq only writes the words,
// and a template is used when Groq fails.
// 5 reviews a minute per user (Chapter 10 L26). It runs after login,
// so it counts per user instead of per IP.
const aiReviewLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => req.user.userId,
    message: { error: "Too many reviews. Wait a minute." },
});

app.post(
    "/ai/weekly-review",
    verifySupabaseSession,
    aiReviewLimiter,
    async (req, res) => {
        const days = Number(req.body?.days ?? 7);

        if (!aiReview.ALLOWED_DAYS.includes(days)) {
            return res.status(400).json({
                error: "Days must be 7 or 14",
            });
        }

        const today = aiReview.todayInMalaysia();
        const from = aiReview.windowStart(today, days);

        let facts;

        try {
            // ::text keeps the date as "YYYY-MM-DD" with no time zone shift.
            const rowsResult = await pool.query(
                `SELECT workout_date::text AS workout_date, body_part,
                        exercise_name, sets, reps, weight
                 FROM workouts
                 WHERE user_id = $1
                   AND workout_date BETWEEN $2 AND $3`,
                [req.user.userId, from, today]
            );

            const bestResult = await pool.query(
                `SELECT LOWER(TRIM(exercise_name)) AS exercise_key,
                        MAX(weight) AS best_weight
                 FROM workouts
                 WHERE user_id = $1
                   AND workout_date < $2
                 GROUP BY LOWER(TRIM(exercise_name))`,
                [req.user.userId, from]
            );

            facts = aiReview.buildFacts(rowsResult.rows, bestResult.rows, {
                days,
                today,
            });
        } catch (error) {
            console.error("POST /ai/weekly-review failed:", error.message);

            return res.status(500).json({
                error: "Unable to load your workouts",
            });
        }

        // Nothing to review, so do not spend a Groq request on it.
        if (facts.sessions === 0) {
            return res.json({
                facts,
                source: "empty",
                review: null,
            });
        }

        try {
            const review = await aiReview.askGroq(facts);

            return res.json({ facts, source: "ai", review });
        } catch (error) {
            console.error("AI review failed:", error.name, error.message);

            return res.json({
                facts,
                source: "template",
                review: aiReview.templateReview(facts),
            });
        }
    }
);

const PORT = process.env.PORT || 3000;

if (require.main === module) {
    app.listen(PORT, () => {
        console.log(`Server is running at http://localhost:${PORT}`);
    });
}

module.exports = app;
