import dotenv from "dotenv";
dotenv.config();

import fetch from "node-fetch";
import { sendPushNotification } from "../shared/push-notification.js";

const EMAIL = process.env.ARBOX_USER_EMAIL;
const PASSWORD = process.env.ARBOX_USER_PASSWORD;
const ALERTZY_KEY = process.env.ALERTZY_ACCOUNT_KEY;
const DRY_RUN = process.env.DRY_RUN === "true";
const MEMBERSHIP_ID = 13327706;
const LOCATION_ID = 21697;
const BASE_URL = "https://apiappv2.arboxapp.com/api/v2";

const DATE = "2026-12-20";
const DAY_LABEL = "ראשון 20.12";
const PRIORITY = ["09:00", "10:00", "17:00", "18:00", "19:00"];
const TZ_OFFSET = "+02:00"; // Israel winter time

const login = async () => {
    const res = await fetch(`${BASE_URL}/user/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
    });
    if (res.status !== 200) throw new Error(`Login failed: HTTP ${res.status}`);
    const data = await res.json();
    return { token: data.data.token, refreshToken: data.data.refreshToken };
};

const getSchedule = async (token, refreshToken) => {
    const res = await fetch(`${BASE_URL}/schedule/betweenDates`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            accesstoken: token,
            refreshtoken: refreshToken,
        },
        body: JSON.stringify({
            from: `${DATE}T00:00:00.000Z`,
            locations_box_id: LOCATION_ID,
            to: `${DATE}T00:00:00.000Z`,
        }),
    });
    if (res.status !== 200) throw new Error(`Schedule fetch failed: HTTP ${res.status}`);
    const data = await res.json();
    return data.data || [];
};

const findClass = (schedule, time) =>
    schedule.find(
        (cls) =>
            cls.time === time &&
            (cls.box_categories?.name?.toLowerCase().includes("strength") ||
                cls.box_categories?.name?.toLowerCase().includes("power"))
    ) || null;

const FINAL = process.env.FINAL === "true" || Date.now() >= Date.parse(`${DATE}T18:25:00${TZ_OFFSET}`);
const isEnrolled = (cls) => cls?.schedule_user?.some(u => u.membership_user_fk === MEMBERSHIP_ID);
const isOpen = (time) => Date.now() >= Date.parse(`${DATE}T${time}:00${TZ_OFFSET}`) - 12 * 3600 * 1000;
const log = [];
const note = (line) => { console.log(line); log.push(line); };
const nowLabel = () => new Date().toLocaleTimeString("he-IL", { timeZone: "Asia/Jerusalem", hour: "2-digit", minute: "2-digit" });
const notify = async (title, msg) => {
    if (!DRY_RUN && ALERTZY_KEY) await sendPushNotification(ALERTZY_KEY, title, msg);
};

const enroll = async (cls, token, refreshToken) => {
    if (DRY_RUN) {
        console.log(`[DRY RUN] Would enroll in: ${cls.box_categories.name} at ${cls.time} on ${DATE}`);
        return { ok: true };
    }
    const res = await fetch(`${BASE_URL}/scheduleUser/insert`, {
        method: "POST",
        headers: { "Content-Type": "application/json", accesstoken: token, refreshtoken: refreshToken },
        body: JSON.stringify({ extras: null, membership_user_id: MEMBERSHIP_ID, schedule_id: cls.id }),
    });
    const data = await res.json();
    return { ok: res.status === 200, data };
};

console.log(`One-time Dec 20 enrollment — priority: ${PRIORITY.join(", ")}`);
const { token, refreshToken } = await login();
const schedule = await getSchedule(token, refreshToken);

// Already enrolled in any priority slot? Then stop silently (hourly job keeps firing).
for (const time of PRIORITY) {
    if (isEnrolled(findClass(schedule, time))) {
        note(`Already enrolled at ${time} — nothing to do.`);
        await notify(`ℹ️ ריצה ${nowLabel()}`, `כבר רשומה ל-${time} (${DAY_LABEL}) — אין מה לעשות`);
        process.exit(0);
    }
}

for (const time of PRIORITY) {
    const cls = findClass(schedule, time);
    if (!cls) { note(`${time}: לא נמצא שיעור`); continue; }
    if (!isOpen(time)) { note(`${time}: ההרשמה עדיין לא נפתחה`); continue; }
    if (cls.free <= 0) { note(`${time}: מלא`); continue; }

    const label = `${cls.box_categories.name} ${time} (${DAY_LABEL})`;
    const result = await enroll(cls, token, refreshToken);
    if (result.ok) {
        console.log(`Enrolled! ${label}`);
        await notify("✅ נרשמת!", `✅ ${label}\n${log.join("\n")}`.trim());
        process.exit(0);
    }
    const rawReason = result.data?.error?.messageToUser || result.data?.message;
    const reason = Array.isArray(rawReason)
        ? rawReason[0]?.message || JSON.stringify(rawReason[0])
        : typeof rawReason === "string" ? rawReason : JSON.stringify(rawReason);
    note(`${time}: הרישום נכשל — ${reason}`);
}

console.log("No spot this run.");
await notify(
    FINAL ? "⏳ ריצה אחרונה — לא נמצא מקום" : `⏳ ריצה ${nowLabel()} — עדיין לא נרשמת`,
    `${DAY_LABEL}\n${log.join("\n")}`
);
process.exit(0);
