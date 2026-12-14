// Fills the posts table with test posts so you can check pagination.
//
//   node seed-posts.js <username> [count]    add test posts (default 60)
//   node seed-posts.js --clean <username>    remove that user's test posts
//
// Every test post starts with "[seed]", which is how --clean finds them.

require("dotenv").config();

const { pool } = require("./db");

const SEED_TAG = "[seed]";

const captions = [
    "Bench press felt strong today.",
    "Leg day done, stairs are my enemy now.",
    "Easy recovery walk and a long stretch.",
    "New personal best on deadlift!",
    "Shoulders and core, short and sweet.",
    "Back day: rows, pull-ups and face pulls.",
    "Arms pumped after supersets.",
    "Rest day, but still hit my protein.",
];

async function findUserId(username) {
    const result = await pool.query(
        "SELECT id FROM users WHERE username = $1",
        [username]
    );

    if (result.rows.length === 0) {
        throw new Error(`No user called "${username}"`);
    }

    return result.rows[0].id;
}

async function seed(username, count) {
    const userId = await findUserId(username);

    // One post per hour going back in time, so they sort in a clear order.
    const result = await pool.query(
        `INSERT INTO posts (author_id, content, visibility, created_at)
         SELECT
             $1,
             $2 || ' #' || n || ' ' || ($3::text[])[1 + (n % array_length($3::text[], 1))],
             'public',
             NOW() - (n * INTERVAL '1 hour')
         FROM generate_series(1, $4) AS n
         RETURNING id`,
        [userId, SEED_TAG, captions, count]
    );

    console.log(`Added ${result.rowCount} test posts for ${username}.`);
}

async function clean(username) {
    const userId = await findUserId(username);

    const result = await pool.query(
        `DELETE FROM posts
         WHERE author_id = $1 AND content LIKE $2`,
        [userId, `${SEED_TAG}%`]
    );

    console.log(`Removed ${result.rowCount} test posts for ${username}.`);
}

async function main() {
    const args = process.argv.slice(2);

    if (args[0] === "--clean" && args[1]) {
        await clean(args[1]);
        return;
    }

    const [username, countArg = "60"] = args;
    const count = Number(countArg);

    if (!username || !Number.isInteger(count) || count < 1 || count > 500) {
        console.log("Usage: node seed-posts.js <username> [count 1-500]");
        console.log("       node seed-posts.js --clean <username>");
        process.exitCode = 1;
        return;
    }

    await seed(username, count);
}

main()
    .catch((error) => {
        console.error(error.message);
        process.exitCode = 1;
    })
    .finally(() => pool.end());
