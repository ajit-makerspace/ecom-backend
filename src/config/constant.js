const parsedCooldownHours = Number(
  process.env.ACCOUNT_REACTIVATION_COOLDOWN_HOURS
);

/**
 * Hours a self-deleted customer must wait before reactivating or re-registering
 * with the same email address. Configurable via ACCOUNT_REACTIVATION_COOLDOWN_HOURS.
 */
export const ACCOUNT_REACTIVATION_COOLDOWN_HOURS =
  Number.isFinite(parsedCooldownHours) && parsedCooldownHours >= 0
    ? parsedCooldownHours
    : 24;

export const DEACTIVATED_ACCOUNT_SUPPORT_MESSAGE =
  'Your account has been deactivated. Please contact support.';

/**
 * Formats a remaining cooldown duration into a concise human-readable string.
 * @param {number} remainingMs
 * @returns {string}
 */
export function formatReactivationRemaining(remainingMs) {
  const totalMinutes = Math.max(1, Math.ceil(remainingMs / (60 * 1000)));
  if (totalMinutes < 60) {
    return `${totalMinutes} ${totalMinutes === 1 ? 'minute' : 'minutes'}`;
  }
  const totalHours = Math.ceil(remainingMs / (60 * 60 * 1000));
  return `${totalHours} ${totalHours === 1 ? 'hour' : 'hours'}`;
}

/**
 * Evaluates whether a soft-deleted account has passed the reactivation cooldown.
 * @param {Date|string|null|undefined} deletedAt
 * @param {number} [nowMs=Date.now()]
 * @param {number} [cooldownHours=ACCOUNT_REACTIVATION_COOLDOWN_HOURS]
 */
export function getAccountReactivationStatus(
  deletedAt,
  nowMs = Date.now(),
  cooldownHours = ACCOUNT_REACTIVATION_COOLDOWN_HOURS
) {
  if (!deletedAt) {
    return {
      isDeleted: false,
      canReactivate: false,
      remainingMs: 0,
      message: null,
    };
  }

  const deletedMs = new Date(deletedAt).getTime();
  if (!Number.isFinite(deletedMs)) {
    return {
      isDeleted: true,
      canReactivate: false,
      remainingMs: cooldownHours * 3600 * 1000,
      message: `Your account was recently deactivated. Please try signing in or creating an account again after ${cooldownHours} ${
        cooldownHours === 1 ? 'hour' : 'hours'
      }.`,
    };
  }

  const safeHours =
    Number.isFinite(cooldownHours) && cooldownHours >= 0 ? cooldownHours : 24;
  const cooldownMs = safeHours * 60 * 60 * 1000;
  const remainingMs = Math.max(0, deletedMs + cooldownMs - nowMs);

  if (remainingMs === 0) {
    return {
      isDeleted: true,
      canReactivate: true,
      remainingMs: 0,
      message: null,
    };
  }

  const remainingLabel = formatReactivationRemaining(remainingMs);
  return {
    isDeleted: true,
    canReactivate: false,
    remainingMs,
    message: `This account was recently deactivated. For security, please try signing in or registering again in ${remainingLabel} (${safeHours}-hour cooldown).`,
  };
}
