/** Store deadlines rather than ticks so opening email or backgrounding the app
 * does not extend the server's resend wait. */
export function otpResendDeadline(response: { resendIn?: number }, now = Date.now()): number {
  const seconds = typeof response.resendIn === 'number' && Number.isFinite(response.resendIn)
    && response.resendIn >= 0 && response.resendIn <= 3600 ? response.resendIn : 60;
  return now + Math.ceil(seconds) * 1000;
}

export function otpResendSeconds(deadline: number, now = Date.now()): number {
  return Math.max(0, Math.ceil((deadline - now) / 1000));
}
