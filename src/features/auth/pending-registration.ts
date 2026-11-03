import { otpResendDeadline } from './otp-delivery';

/**
 * In-memory holder for registration details between the register form and the
 * OTP verification screen. Kept out of router params so the password never
 * appears in navigation state or logs.
 */
export interface PendingRegistration {
  name: string;
  email: string;
  password: string;
  resendAt: number;
}

let pending: PendingRegistration | null = null;

export function setPendingRegistration(data: Omit<PendingRegistration, 'resendAt'>, response: { resendIn?: number } = {}) {
  pending = { ...data, resendAt: otpResendDeadline(response) };
}

export function updatePendingRegistrationDelivery(response: { resendIn?: number }): number {
  const resendAt = otpResendDeadline(response);
  if (pending) pending = { ...pending, resendAt };
  return resendAt;
}

export function getPendingRegistration(): PendingRegistration | null {
  return pending;
}

export function clearPendingRegistration() {
  pending = null;
}
