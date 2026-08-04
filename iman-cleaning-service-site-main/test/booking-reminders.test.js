const assert = require("assert");
const crypto = require("crypto");
const {
  buildReminderEmail,
  buildReminderSms,
  reminderStageForBooking
} = require("../api/booking/_notifications");
const { processDueReminders } = require("../api/booking/_reminders");

function booking(schedule, overrides = {}) {
  return {
    id: "BK-1001",
    client_name: "Test Customer",
    email: "customer@example.com",
    phone: "+17185550100",
    service: "standard",
    service_label: "Standard Cleaning",
    address: "123 Test Street, Queens, NY",
    schedule,
    status: "Confirmed",
    estimate: {},
    ...overrides
  };
}

async function run() {
  const previousEveningNow = new Date("2026-08-05T00:15:00.000Z"); // Aug 4, 8:15 PM New York
  const nextMorning = new Date("2026-08-05T14:00:00.000Z"); // Aug 5, 10:00 AM New York
  assert.equal(reminderStageForBooking(booking(nextMorning), previousEveningNow), "previous_evening");

  assert.equal(
    reminderStageForBooking(booking("2026-08-05T14:00:00.000Z"), new Date("2026-08-05T08:30:00.000Z")),
    "six_hours"
  );
  assert.equal(
    reminderStageForBooking(booking("2026-08-05T14:00:00.000Z"), new Date("2026-08-05T13:15:00.000Z")),
    "one_hour"
  );

  const oldSecret = process.env.BOOKING_MANAGEMENT_SECRET;
  const oldSite = process.env.PUBLIC_SITE_URL;
  process.env.BOOKING_MANAGEMENT_SECRET = crypto.randomBytes(32).toString("hex");
  process.env.PUBLIC_SITE_URL = "https://www.imancleaningservice.com";
  const email = buildReminderEmail(booking(nextMorning), "previous_evening");
  const sms = buildReminderSms(booking(nextMorning), "previous_evening");
  assert(email.text.includes("manage-booking.html?token="));
  assert(email.html.includes("Manage or reschedule appointment"));
  assert(sms.includes("Manage or reschedule securely:"));
  process.env.BOOKING_MANAGEMENT_SECRET = oldSecret;
  process.env.PUBLIC_SITE_URL = oldSite;

  const updates = [];
  let emailCalls = 0;
  let smsCalls = 0;
  const retryBooking = booking("2026-08-05T14:00:00.000Z");
  const first = await processDueReminders({
    now: new Date("2026-08-05T08:30:00.000Z"),
    listBookings: async () => [retryBooking],
    sendEmail: async () => {
      emailCalls += 1;
      return { status: emailCalls === 1 ? "failed" : "sent", messageId: emailCalls === 1 ? "" : "email-2", error: emailCalls === 1 ? "Temporary Gmail error" : "" };
    },
    sendSms: async () => {
      smsCalls += 1;
      return { status: "sent", messageId: "sms-1", error: "" };
    },
    updateEstimate: async (id, estimate) => {
      updates.push({ id, estimate });
      retryBooking.estimate = estimate;
    }
  });
  assert.equal(first.retryPending, 1);
  assert.equal(emailCalls, 1);
  assert.equal(smsCalls, 1);
  assert.equal(retryBooking.estimate.reminders.six_hours.email.status, "retry_pending");
  assert.equal(retryBooking.estimate.reminders.six_hours.sms.status, "sent");

  const beforeRetry = await processDueReminders({
    now: new Date("2026-08-05T08:35:00.000Z"),
    listBookings: async () => [retryBooking],
    sendEmail: async () => { emailCalls += 1; return { status: "sent", messageId: "too-early", error: "" }; },
    sendSms: async () => { smsCalls += 1; return { status: "sent", messageId: "duplicate", error: "" }; },
    updateEstimate: async (id, estimate) => { updates.push({ id, estimate }); retryBooking.estimate = estimate; }
  });
  assert.equal(beforeRetry.results[0].status, "already_processed");
  assert.equal(emailCalls, 1);
  assert.equal(smsCalls, 1);

  const afterRetry = await processDueReminders({
    now: new Date("2026-08-05T08:46:00.000Z"),
    listBookings: async () => [retryBooking],
    sendEmail: async () => { emailCalls += 1; return { status: "sent", messageId: "email-2", error: "" }; },
    sendSms: async () => { smsCalls += 1; return { status: "sent", messageId: "duplicate", error: "" }; },
    updateEstimate: async (id, estimate) => { updates.push({ id, estimate }); retryBooking.estimate = estimate; }
  });
  assert.equal(afterRetry.sent, 1);
  assert.equal(emailCalls, 2);
  assert.equal(smsCalls, 1);
  assert.equal(retryBooking.estimate.reminders.six_hours.email.attempts, 2);
  assert.equal(retryBooking.estimate.reminders.six_hours.email.messageId, "email-2");

  console.log("booking-reminders.test.js: all assertions passed");
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
