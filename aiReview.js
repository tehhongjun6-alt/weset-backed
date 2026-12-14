// AI weekly review (Mission 12, Chapter 10 + Chapter 11 pattern).
// - buildFacts: the server works out every number. The AI never does maths.
// - askGroq: the AI only turns those facts into a summary and suggestions.
// - templateReview: a plain review used when Groq fails or has no key.

const AI_URL = "https://api.groq.com/openai/v1/chat/completions";
const AI_MODEL = "openai/gpt-oss-120b";

const BODY_PARTS = ["chest", "shoulder", "arm", "leg", "core", "back"];
const ALLOWED_DAYS = [7, 14];

const SYSTEM_PROMPT =
    "You are a friendly gym coach inside the WESET workout tracker. " +
    "You get facts about one user's recent training as JSON. " +
    "Write a short summary (under 80 words) and 2 to 3 short, practical suggestions. " +
    "Only use the facts you are given. Do not invent numbers, exercises, dates or names. " +
    "Do not give medical advice. Answer in English.";

// "YYYY-MM-DD" for today in Malaysia (UTC+8), like todayInMalaysia() in Chapter 11.
function todayInMalaysia(now = new Date()) {
    const malaysia = new Date(now.getTime() + 8 * 60 * 60 * 1000);
    return malaysia.toISOString().slice(0, 10);
}

// Adds (or subtracts) whole days to a "YYYY-MM-DD" string.
function addDays(dateText, days) {
    const date = new Date(`${dateText}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
}

// The first day of the review window. 7 days = today and the 6 days before it.
function windowStart(today, days) {
    return addDays(today, -(days - 1));
}

// rows: this user's workouts inside the window,
//   [{ workout_date: "YYYY-MM-DD", body_part, exercise_name, sets, reps, weight }]
// previousBest: heaviest weight per exercise BEFORE the window,
//   [{ exercise_key: "bench press", best_weight }]
function buildFacts(rows, previousBest, { days, today }) {
    const dates = new Set();
    const partSets = {};
    const exercises = {};
    let totalSets = 0;
    let totalVolume = 0;

    for (const row of rows) {
        const sets = Number(row.sets);
        const reps = Number(row.reps);
        const weight = Number(row.weight);
        const key = row.exercise_name.trim().toLowerCase();

        dates.add(row.workout_date);
        partSets[row.body_part] = (partSets[row.body_part] || 0) + sets;
        totalSets += sets;
        totalVolume += sets * reps * weight;

        if (!exercises[key]) {
            exercises[key] = { name: row.exercise_name.trim(), sets: 0, bestWeight: 0 };
        }
        exercises[key].sets += sets;
        exercises[key].bestWeight = Math.max(exercises[key].bestWeight, weight);
    }

    const bestBefore = {};
    for (const item of previousBest) {
        bestBefore[item.exercise_key] = Number(item.best_weight);
    }

    // A PR only counts when there was an earlier record to beat.
    const personalRecords = [];
    for (const [key, exercise] of Object.entries(exercises)) {
        const before = bestBefore[key];
        if (before !== undefined && exercise.bestWeight > before) {
            personalRecords.push({
                exercise: exercise.name,
                newBest: exercise.bestWeight,
                previousBest: before,
            });
        }
    }

    const bodyPartsTrained = BODY_PARTS.filter((part) => partSets[part]).map(
        (part) => ({ bodyPart: part, sets: partSets[part] })
    );

    return {
        days,
        from: windowStart(today, days),
        to: today,
        sessions: dates.size,
        totalSets,
        totalVolumeKg: Math.round(totalVolume),
        bodyPartsTrained,
        bodyPartsMissed: BODY_PARTS.filter((part) => !partSets[part]),
        topExercises: Object.values(exercises)
            .sort((a, b) => b.sets - a.sets)
            .slice(0, 5)
            .map((exercise) => ({
                exercise: exercise.name,
                sets: exercise.sets,
                bestWeight: exercise.bestWeight,
            })),
        personalRecords,
    };
}

// Checks the AI reply with code, as Chapter 10 L23 says. Throws if it is wrong.
function validateReview(review) {
    if (!review || typeof review.summary !== "string" || !review.summary.trim()) {
        throw new Error("AI review has no summary");
    }

    if (!Array.isArray(review.suggestions)) {
        throw new Error("AI review has no suggestions");
    }

    const suggestions = review.suggestions
        .filter((text) => typeof text === "string" && text.trim())
        .map((text) => text.trim())
        .slice(0, 3);

    if (suggestions.length < 2) {
        throw new Error("AI review has fewer than 2 suggestions");
    }

    return { summary: review.summary.trim(), suggestions };
}

// Asks Groq for { summary, suggestions }. Throws on any failure,
// so the route can fall back to templateReview().
async function askGroq(facts) {
    const key = process.env.GROQ_API_KEY;

    if (!key) {
        throw new Error("GROQ_API_KEY is not set");
    }

    const response = await fetch(AI_URL, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            model: AI_MODEL,
            messages: [
                { role: "system", content: SYSTEM_PROMPT },
                { role: "user", content: JSON.stringify(facts) },
            ],
            max_completion_tokens: 1000,
            response_format: {
                type: "json_schema",
                json_schema: {
                    name: "weekly_review",
                    strict: true,
                    schema: {
                        type: "object",
                        properties: {
                            summary: { type: "string" },
                            suggestions: {
                                type: "array",
                                items: { type: "string" },
                            },
                        },
                        required: ["summary", "suggestions"],
                        additionalProperties: false,
                    },
                },
            },
        }),
        signal: AbortSignal.timeout(15000),
    });

    if (!response.ok) {
        // Only the status goes to the log, never the user's data.
        throw new Error(`Groq answered ${response.status}`);
    }

    const data = await response.json();
    const content = data.choices?.[0]?.message?.content;

    return validateReview(JSON.parse(content));
}

// A plain review from the same facts, with no AI involved.
function templateReview(facts) {
    const period = `the last ${facts.days} days`;
    const summary =
        `In ${period} you trained on ${facts.sessions} day(s), ` +
        `doing ${facts.totalSets} sets with a total volume of ${facts.totalVolumeKg} kg.` +
        (facts.personalRecords.length
            ? ` New personal record(s): ${facts.personalRecords
                  .map((pr) => `${pr.exercise} ${pr.newBest} kg`)
                  .join(", ")}.`
            : "");

    const suggestions = [];

    if (facts.bodyPartsMissed.length) {
        suggestions.push(`Add some work for: ${facts.bodyPartsMissed.join(", ")}.`);
    }

    if (facts.sessions < 3) {
        suggestions.push("Try to train at least 3 days a week to keep progressing.");
    } else {
        suggestions.push("Good consistency. Keep the same routine and add a little weight when it feels easy.");
    }

    suggestions.push("Get enough sleep and protein so your muscles can recover.");

    return { summary, suggestions: suggestions.slice(0, 3) };
}

module.exports = {
    ALLOWED_DAYS,
    BODY_PARTS,
    todayInMalaysia,
    addDays,
    windowStart,
    buildFacts,
    validateReview,
    askGroq,
    templateReview,
};
