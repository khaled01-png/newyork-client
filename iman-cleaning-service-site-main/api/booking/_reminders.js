const {
  cleanText,
  json,
  listReminderBookings,
  updateBookingEstimate
} = require("./_shared");
const {
  reminderStageForBooking,
  sendBookingReminderEmail,
  sendBookingReminderSms
} = require("./_notifications");

const MAX_DELIVERY_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [15 * 60 * 1000, 45 * 60 * 1000, 2 * 60 * 60 * 1000];

function authorized(request) {
  const secret = process.env.CRON_SECRET || "";
  return Boolean(secret) && request.headers.authorization === `Bearer ${secret}`;
}

function deliveryState(stageState, channel) {
  const nested = stageState?.[channel];
  if (nested && typeof nested === "object") return nested;

  // Preserve compatibility with reminder records written by the previous implementation.
  const prefix = channel === "email" ? "email" : "sms";
  if (stageState?.[`${prefix}SentAt`]) {
    return {
      status: "sent",
      attempts: 1,
      sentAt: stageState[`${prefix}SentAt`],
      messageId: stageState[`${prefix}MessageId`] || "",
      lastError: "",
      nextRetryAt: ""
    };
  }
  return { status: "pending", attempts: 0, sentAt: "", messageId: "", lastError: "", nextRetryAt: "" };
}

function shouldAttemptDelivery(state, now) {
  if (state.status === "sent" || state.status === "skipped") return false;
  if (Number(state.attempts || 0) >= MAX_DELIVERY_ATTEMPTS) return false;
  if (!state.nextRetryAt) return true;
  const retryAt = new Date(state.nextRetryAt);
  return !Number.isFinite(retryAt.getTime()) || retryAt.getTime() <= now.getTime();
}

function nextDeliveryState(previous, delivery, now) {
  const attemptedAt = now.toISOString();
  if (delivery.status === "sent") {
    return {
      status: "sent",
      attempts: Number(previous.attempts || 0) + 1,
      attemptedAt,
      sentAt: attemptedAt,
      messageId: delivery.messageId || "",
      lastError: "",
      nextRetryAt: ""
    };
  }

  const attempts = Number(previous.attempts || 0) + 1;
  const terminal = delivery.status === "skipped" || attempts >= MAX_DELIVERY_ATTEMPTS;
  const delay = RETRY_DELAYS_MS[Math.min(attempts - 1, RETRY_DELAYS_MS.length - 1)];
  return {
    status: terminal ? "skipped" : "retry_pending",
    attempts,
    attemptedAt,
    sentAt: "",
    messageId: "",
    lastError: cleanText(delivery.error || "Reminder delivery failed.", 500),
    nextRetryAt: terminal ? "" : new Date(now.getTime() + delay).toISOString()
  };
}

async function deliverChannel({ booking, stage, channel, state, send, now }) {
  if (!shouldAttemptDelivery(state, now)) {
    return { state, attempted: false, delivery: { status: state.status, messageId: state.messageId || "", error: state.lastError || "" } };
  }

  try {
    const delivery = await send(booking, stage);
    return { state: nextDeliveryState(state, delivery, now), attempted: true, delivery };
  } catch (error) {
    const delivery = { status: "failed", messageId: "", error: error.message || "Reminder delivery failed." };
    return { state: nextDeliveryState(state, delivery, now), attempted: true, delivery };
  }
}

async function processDueReminders({
  now = new Date(),
  listBookings = listReminderBookings,
  sendEmail = sendBookingReminderEmail,
  sendSms = sendBookingReminderSms,
  updateEstimate = updateBookingEstimate
} = {}) {
  const bookings = await listBookings();
  const results = [];

  for (const booking of bookings) {
    const estimate = booking.estimate && typeof booking.estimate === "object" ? booking.estimate : {};
    const reminders = estimate.reminders && typeof estimate.reminders === "object" ? estimate.reminders : {};
    const stage = reminderStageForBooking(booking, now, reminders);
    if (!stage) continue;

    const existingStage = reminders[stage] && typeof reminders[stage] === "object" ? reminders[stage] : {};
    const emailState = deliveryState(existingStage, "email");
    const smsState = deliveryState(existingStage, "sms");

    if (!shouldAttemptDelivery(emailState, now) && !shouldAttemptDelivery(smsState, now)) {
      results.push({ bookingId: booking.id, stage, status: "already_processed" });
      continue;
    }

    const emailResult = await deliverChannel({
      booking,
      stage,
      channel: "email",
      state: emailState,
      send: sendEmail,
      now
    });
    const smsResult = await deliverChannel({
      booking,
      stage,
      channel: "sms",
      state: smsState,
      send: sendSms,
      now
    });

    const nextStage = {
      ...existingStage,
      firstDueAt: existingStage.firstDueAt || now.toISOString(),
      lastProcessedAt: now.toISOString(),
      email: emailResult.state,
      sms: smsResult.state,
      // Keep legacy fields so existing operational tooling remains compatible.
      ...(emailResult.state.sentAt ? { emailSentAt: emailResult.state.sentAt, emailMessageId: emailResult.state.messageId || "" } : {}),
      ...(smsResult.state.sentAt ? { smsSentAt: smsResult.state.sentAt, smsMessageId: smsResult.state.messageId || "" } : {})
    };

    try {
      await updateEstimate(booking.id, {
        ...estimate,
        reminders: {
          ...reminders,
          [stage]: nextStage
        }
      });
    } catch (error) {
      results.push({
        bookingId: booking.id,
        stage,
        status: "logging_error",
        emailStatus: emailResult.state.status,
        smsStatus: smsResult.state.status,
        error: cleanText(error.message || "Reminder status could not be recorded.", 500)
      });
      continue;
    }

    const states = [emailResult.state.status, smsResult.state.status];
    const status = states.includes("retry_pending")
      ? "retry_pending"
      : states.includes("sent")
        ? "sent"
        : "skipped";
    results.push({
      bookingId: booking.id,
      stage,
      status,
      emailStatus: emailResult.state.status,
      emailAttempts: emailResult.state.attempts,
      smsStatus: smsResult.state.status,
      smsAttempts: smsResult.state.attempts,
      processedAt: now.toISOString()
    });
  }

  return {
    checked: bookings.length,
    due: results.length,
    sent: results.filter((result) => result.status === "sent").length,
    retryPending: results.filter((result) => result.status === "retry_pending").length,
    errors: results.filter((result) => result.status === "logging_error").length,
    results
  };
}

module.exports = async function handler(request, response) {
  try {
    if (request.method !== "GET") {
      return json(response, 405, { error: "Method not allowed." });
    }
    if (!authorized(request)) {
      return json(response, 401, { error: "Unauthorized." });
    }
    const result = await processDueReminders();
    return json(response, 200, { ok: true, ...result });
  } catch (error) {
    return json(response, error.statusCode || 500, {
      error: error.message || "Booking reminders could not be processed.",
      setup: error.setup,
      details: error.details
    });
  }
};

module.exports.processDueReminders = processDueReminders;
module.exports.deliveryState = deliveryState;
module.exports.shouldAttemptDelivery = shouldAttemptDelivery;
