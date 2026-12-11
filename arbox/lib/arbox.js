import { Cron } from "croner";
import { addDays, format, subSeconds } from "date-fns";
import fetch from "node-fetch";

import { sendPushNotification } from "../../shared/push-notification.js";
import { scheduleClasses, fallbackSchedule } from "../data/schedule.js";
import config from "../data/config.js";
const {
	user_creds,
	registerTime: REGISTER_TIME,
	remindersTime,
	maxClassesPerMonth,
	timezone: TIMEZONE,
	coach_priorities: COACH_PRIORITIES,
	alertzyAccountKey,
} = config;

// global vars
let jobs = [];
let cachedLocationId;

let user = {
	creds: {
		email: user_creds.email,
		password: user_creds.password,
	},
	id: undefined,
	token: "",
	refreshToken: "",
	membership_id: undefined,
};

export const loginArbox = async () => {
	try {
		const response = await fetch(
			"https://apiappv2.arboxapp.com/api/v2/user/login",
			{
				method: "POST",
				headers: {
					Accept: "application/json, text/plain, */*",
					"Content-Type": "application/json",
				},
				body: JSON.stringify(user.creds),
			}
		);

		if (response.status !== 200) {
			const errorBody = await response.text();
			throw new Error(`Login HTTP ${response.status}: ${errorBody}`);
		}

		const responseData = await response.json();

		user = {
			...user,
			...responseData.data,
			membership_id: 13327706,
		};

		console.log("User logged in succesfully.");
	} catch (e) {
		console.log("Login failed.");
		throw e;
	}
};

export const createEnrollmentJobs = async (onlyDays = null) => {
	if (!user.token) await loginArbox();

	let schedule = onlyDays
		? scheduleClasses.filter((c) => onlyDays.includes(c.dayOfWeek))
		: scheduleClasses;

	console.log("Desired schedule: ", schedule);

	const getNextDateForDay = (dayOfWeek) => {
		const today = new Date();
		const daysUntil = (dayOfWeek - today.getDay() + 7) % 7 || 7;
		return format(addDays(today, daysUntil), "yyyy-MM-dd");
	};

	// fetch all unique days in parallel
	const uniqueDays = [...new Set(schedule.map((c) => c.dayOfWeek))];
	const scheduleByDay = {};
	await Promise.all(
		uniqueDays.map(async (day) => {
			const date = getNextDateForDay(day);
			const boxSchedule = await getArboxScheduleByDate(date);
			if (boxSchedule === null || boxSchedule === undefined) {
				console.log("Could not fetch schedule for " + date);
			} else if (boxSchedule.length === 0) {
				console.log("Schedule not published yet for " + date);
				scheduleByDay[day] = { date, boxSchedule, notPublished: true };
			} else {
				scheduleByDay[day] = { date, boxSchedule, notPublished: false };
			}
		})
	);

	const daysWithJobs = new Set();
	const daysFullyBooked = new Set();

	for (const classObj of schedule) {
		const dayData = scheduleByDay[classObj.dayOfWeek];
		if (!dayData) continue;

		const { date: nextDate, boxSchedule } = dayData;

		let optionalClasses = [];
		for (const boxClass of boxSchedule) {
			if (
				boxClass.time === classObj.start_time &&
				boxClass.box_categories.name.trim().toLowerCase().includes(classObj.class_name.toLowerCase())
			) {
				optionalClasses.push(boxClass);
			}
		}

		if (optionalClasses.length === 0) {
			console.log(
				"no matching classes found for the time " + classObj.start_time
			);
			continue;
		}

		// filter out full classes
		const availableClasses = optionalClasses.filter(c => c.free > 0);
		if (availableClasses.length === 0) {
			console.log(`Class full at ${classObj.start_time} (${classObj.class_name})`);
			daysFullyBooked.add(classObj.dayOfWeek);
			continue;
		}

		let selected_class = availableClasses[0];
		outer: for (const coach of COACH_PRIORITIES) {
			for (const currClass of availableClasses) {
				if (currClass.coach && coach === currClass.coach.full_name) {
					selected_class = currClass;
					break outer;
				}
			}
		}

		const newJob = {
			extras: null,
			membership_user_id: user.membership_id,
			schedule_id: selected_class.id,
			workoutDetails: { ...classObj, date: nextDate },
		};
		addJob(newJob);
		daysWithJobs.add(classObj.dayOfWeek);
	}

	// For days where preferred slots are all full, try fallback slots
	const daysFullNoFallback = new Set();
	const daysFullWithFallback = new Set();
	const fullDaysWithoutJob = uniqueDays.filter((d) => daysFullyBooked.has(d) && !daysWithJobs.has(d));
	for (const day of fullDaysWithoutJob) {
		const { date: nextDate, boxSchedule } = scheduleByDay[day];
		const fallbacks = fallbackSchedule.filter((c) => c.dayOfWeek === day);
		let addedFallback = false;

		for (const classObj of fallbacks) {
			if (daysWithJobs.has(day)) break;

			let optionalClasses = [];
			for (const boxClass of boxSchedule) {
				if (
					boxClass.time === classObj.start_time &&
					boxClass.box_categories.name.trim().toLowerCase().includes(classObj.class_name.toLowerCase())
				) {
					optionalClasses.push(boxClass);
				}
			}

			if (optionalClasses.length === 0) continue;

			const availableClasses = optionalClasses.filter(c => c.free > 0);
			if (availableClasses.length === 0) continue;

			let selected_class = availableClasses[0];
			outer2: for (const coach of COACH_PRIORITIES) {
				for (const currClass of availableClasses) {
					if (currClass.coach && coach === currClass.coach.full_name) {
						selected_class = currClass;
						break outer2;
					}
				}
			}

			const newJob = {
				extras: null,
				membership_user_id: user.membership_id,
				schedule_id: selected_class.id,
				workoutDetails: { ...classObj, date: nextDate },
			};
			addJob(newJob);
			daysWithJobs.add(day);
			addedFallback = true;
		}

		if (addedFallback) daysFullWithFallback.add(day);
		else daysFullNoFallback.add(day);
	}

	return {
		notPublished: uniqueDays.filter((d) => scheduleByDay[d]?.notPublished && !daysWithJobs.has(d)),
		full: [...daysFullNoFallback],
		fullWithFallback: [...daysFullWithFallback],
		notFound: uniqueDays.filter((d) => !scheduleByDay[d] || (!scheduleByDay[d].notPublished && !daysFullyBooked.has(d) && !daysWithJobs.has(d))),
		missingDays: uniqueDays.filter((d) => !daysWithJobs.has(d)),
	};
};

const getBoxLocationsIdFirst = async (token) => {
	try {
		const response = await fetch(
			"https://apiappv2.arboxapp.com/api/v2/boxes/locations",
			{
				method: "GET",
				headers: {
					Accept: "application/json, text/plain, */*",
					"Content-Type": "application/json",
					accesstoken: token,
				},
			}
		);

		if (response.status !== 200) {
			throw new Error();
		}
		const responseData = await response.json();
		return responseData;
	} catch (e) {
		console.log("Issue with getting arbox locations.");
	}
};

const getArboxScheduleByDate = async (date) => {
	const date_normalized = date + "T00:00:00.000Z";

	if (!cachedLocationId) {
		const locationsData = await getBoxLocationsIdFirst(user.token);
		const allLocations = locationsData?.data?.flatMap(box => box.locations_box) || [];
		cachedLocationId = allLocations.find(loc => loc.id === 21697)?.id;
	}
	const locationsBoxId = cachedLocationId;

	const info = {
		from: date_normalized,
		locations_box_id: locationsBoxId,
		to: date_normalized,
	};

	try {
		const response = await fetch(
			"https://apiappv2.arboxapp.com/api/v2/schedule/betweenDates",
			{
				method: "POST",
				headers: {
					Accept: "application/json, text/plain, */*",
					"Content-Type": "application/json",
					accesstoken: user.token,
					refreshtoken: user.refreshToken,
				},
				body: JSON.stringify(info),
			}
		);

		if (response.status !== 200) {
			throw new Error();
		}

		return (await response.json()).data;
	} catch (e) {
		console.log("Issue with getting a schedule.");
	}
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const getNextDateForDay = (dayOfWeek) => {
	const today = new Date();
	const daysUntil = (dayOfWeek - today.getDay() + 7) % 7 || 7;
	return format(addDays(today, daysUntil), "yyyy-MM-dd");
};

const insertEnrollment = async (scheduleId, attempt = 1) => {
	try {
		const response = await fetch(
			"https://apiappv2.arboxapp.com/api/v2/scheduleUser/insert",
			{
				method: "POST",
				headers: {
					Accept: "application/json, text/plain, */*",
					"Content-Type": "application/json",
					accesstoken: user.token,
					refreshtoken: user.refreshToken,
				},
				body: JSON.stringify({
					extras: null,
					membership_user_id: user.membership_id,
					schedule_id: scheduleId,
				}),
			}
		);
		const data = await response.json();
		if (response.status === 200) return { ok: true };
		const raw = data.error?.messageToUser || data.message;
		const reason = Array.isArray(raw)
			? raw[0]?.message || JSON.stringify(raw[0])
			: typeof raw === "string"
			? raw
			: JSON.stringify(raw);
		return { ok: false, reason };
	} catch (e) {
		console.log(`insertEnrollment(${scheduleId}) attempt ${attempt} threw: ${e?.name}: ${e?.message}${e?.cause ? ` (cause: ${e.cause?.code || e.cause?.message || e.cause})` : ""}`);
		// Several days enroll in parallel at the exact registration instant, and the Arbox
		// API sometimes answers that burst with a non-JSON error (caught here as a generic
		// exception) even though the slot is still free. One quick retry clears it.
		if (attempt < 2) {
			await sleep(300);
			return insertEnrollment(scheduleId, attempt + 1);
		}
		return { ok: false, reason: "error" };
	}
};

// Enrolls a single day end-to-end: polls until the schedule is published (until `pollUntil`, epoch ms),
// then walks the day's slots in priority order and enrolls in the first one with free places.
// Days are independent, so callers run all days in parallel.
export const enrollDay = async (day, { dryRun = false, pollUntil = 0 } = {}) => {
	if (!user.token) await loginArbox();
	const date = getNextDateForDay(day);

	let boxSchedule;
	while (true) {
		boxSchedule = await getArboxScheduleByDate(date);
		if (boxSchedule?.length > 0 || Date.now() >= pollUntil) break;
		await sleep(300);
	}
	if (!boxSchedule || boxSchedule.length === 0) {
		console.log("Schedule not published yet for " + date);
		return { day, date, status: "notPublished", full: [], failures: [] };
	}

	// Safety: never double-book a day (e.g. manual registration, or a checker/retry re-run)
	const alreadyBooked = boxSchedule.find(
		(b) => b.user_booked && /strength|power/i.test(b.box_categories?.name || "")
	);
	if (alreadyBooked) {
		const label = `${alreadyBooked.box_categories.name.trim()} ${alreadyBooked.time} (${date})`;
		console.log(`Already booked: ${label}`);
		return { day, date, status: "enrolled", label, full: [], failures: [], already: true };
	}

	const full = [];
	const failures = [];
	const tried = new Set();
	for (const slot of scheduleClasses.filter((c) => c.dayOfWeek === day)) {
		const matches = boxSchedule.filter(
			(b) =>
				b.time === slot.start_time &&
				b.box_categories.name.trim().toLowerCase().includes(slot.class_name.toLowerCase())
		);
		if (matches.length === 0) {
			console.log(`${date}: no ${slot.class_name} class at ${slot.start_time}`);
			continue;
		}
		for (const cls of matches) {
			if (tried.has(cls.id)) continue;
			tried.add(cls.id);
			const label = `${slot.class_name} ${slot.start_time} (${date})`;
			const slotName = `${slot.start_time} ${slot.class_name}`;
			if (!(cls.free > 0)) {
				console.log(`${date}: class full at ${slotName}`);
				full.push(slotName);
				continue;
			}
			if (dryRun) {
				console.log(`[DRY RUN] Would enroll in ${label}`);
				return { day, date, status: "enrolled", label, full, failures };
			}
			console.log(`${date}: trying ${slotName} (free=${cls.free})`);
			const res = await insertEnrollment(cls.id);
			if (res.ok) {
				console.log(`Enrolled successfully: ${label}`);
				return { day, date, status: "enrolled", label, full, failures };
			}
			console.log(`${label}: ${res.reason}`);
			failures.push(`${label}: ${res.reason}`);
			full.push(slotName); // lost the race / unavailable -> treat like full and try the next slot
		}
	}
	return { day, date, status: full.length ? "full" : "notFound", full, failures };
};

const addJob = (newJobData) => {
	for (const currJob of jobs) {
		if (
			currJob.membership_user_id === newJobData.membership_user_id &&
			currJob.schedule_id === newJobData.schedule_id
		) {
			console.log("Job exist");
			return;
		}
	}
	jobs.push(newJobData);
};

const emptyJobsList = () => {
	jobs = [];
};

export const envokeJobs = async (dryRun = false) => {
	const currentJobs = [...jobs];
	emptyJobsList();

	const results = await Promise.all(currentJobs.map(async (currJob) => {
		try {
			const label = `${currJob.workoutDetails.class_name} ${currJob.workoutDetails.start_time} (${currJob.workoutDetails.date})`;

			if (dryRun) {
				console.log(
					`[DRY RUN] Would enroll in [${currJob.workoutDetails.class_name}] at ${currJob.workoutDetails.start_time} on ${currJob.workoutDetails.date}`
				);
				return null;
			}

			const detailsForRegistration = {
				extras: currJob.extras,
				membership_user_id: currJob.membership_user_id,
				schedule_id: currJob.schedule_id,
			};

			const response = await fetch(
				"https://apiappv2.arboxapp.com/api/v2/scheduleUser/insert",
				{
					method: "POST",
					headers: {
						Accept: "application/json, text/plain, */*",
						"Content-Type": "application/json",
						accesstoken: user.token,
						refreshtoken: user.refreshToken,
					},
					body: JSON.stringify(detailsForRegistration),
				}
			);
			const responseData = await response.json();

			if (response.status === 200) {
				console.log("Enrolled succesfully! 🥳");
				return { succeeded: label };
			} else {
				const rawReason = responseData.error?.messageToUser || responseData.message;
				const reason = Array.isArray(rawReason)
					? rawReason[0]?.message || JSON.stringify(rawReason[0])
					: typeof rawReason === "string"
					? rawReason
					: JSON.stringify(rawReason);
				console.log(reason);
				return { failed: `${label}: ${reason}` };
			}
		} catch (e) {
			console.log("Issue with enrolling to specific class.");
			const label = currJob.workoutDetails
				? `${currJob.workoutDetails.class_name} ${currJob.workoutDetails.start_time} (${currJob.workoutDetails.date})`
				: "unknown class";
			return { failed: `${label}: error` };
		}
	}));

	const succeeded = results.filter(r => r?.succeeded).map(r => r.succeeded);
	const failed = results.filter(r => r?.failed).map(r => r.failed);

	return { succeeded, failed };
};

const pushReminders = async () => {
	try {
		await loginArbox();
		const response = await fetch(
			"https://apiappv2.arboxapp.com/api/v2/user/feed",
			{
				method: "GET",
				headers: {
					Accept: "application/json, text/plain, */*",
					"Content-Type": "application/json",
					accesstoken: user.token,
					refreshtoken: user.refreshToken,
				},
			}
		);
		const responseData = await response.json();

		const pastEnrolls =
			Number(responseData.scheduleUserStatus.results.past) || 0;
		const futureEnrolls =
			Number(responseData.scheduleUserStatus.results.future) || 0;
		const numRegistrations = pastEnrolls + futureEnrolls;
		const numClassesLeft = maxClassesPerMonth - numRegistrations;
		const dayOfMonth = format(new Date(), "d", { timezone: TIMEZONE });

		if (numClassesLeft <= 2 && dayOfMonth >= 28) {
			const strReachedQuota =
				numClassesLeft === 0
					? "You've reached quota! 🙈"
					: "Almost reached quota! 🙈";

			console.log(
				`${strReachedQuota} Registered (incl future): ${numRegistrations}, Left: ${numClassesLeft}`
			);
		}
	} catch (e) {
		console.log("Issue with sending reminder.");
	}
};

const getCronTime = (time) => {
	const timeHours = time.substring(0, 2);
	const timeMin = time.substring(3, 5);
	const timeSec = time.substring(6, 8);
	return `${timeSec} ${timeMin} ${timeHours}`;
};

export const scheduler = async () => {
	console.log(
		"Waiting for the right time to start enrolling [" + REGISTER_TIME + "]🧭"
	);

	const registerTimeHours = REGISTER_TIME.substring(0, 2);
	const registerTimeMin = REGISTER_TIME.substring(3, 5);
	const registerTimeSec = REGISTER_TIME.substring(6, 8);

	const CUT_SECONDS = 30;
	const cutTime = format(
		subSeconds(
			new Date(
				0,
				0,
				0,
				Number(registerTimeHours),
				Number(registerTimeMin),
				Number(registerTimeSec)
			),
			CUT_SECONDS
		),
		"ss mm HH"
	);

	Cron(`${cutTime} * * *`, { timezone: TIMEZONE }, async () => {
		console.log(
			"[Preparing Jobs] Preparing classes info [uptime: " +
				process.uptime() +
				"]"
		);
		await createEnrollmentJobs();
	});

	Cron(
		`${registerTimeSec} ${registerTimeMin} ${registerTimeHours} * * *`,
		{ timezone: TIMEZONE },
		async () => {
			console.log(
				"[Jobs Executer] Enrolling classes [uptime: " + process.uptime() + "]"
			);
			await envokeJobs(false);
		}
	);

	Cron(
		`${getCronTime(remindersTime)} * * *`,
		{ timezone: TIMEZONE },
		async () => {
			console.log("[Reminder] Sending push notification");
			await pushReminders();
		}
	);
};
