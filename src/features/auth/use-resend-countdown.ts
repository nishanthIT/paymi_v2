import { useEffect, useState } from 'react';
import { AppState } from 'react-native';
import { otpResendSeconds } from './otp-delivery';

export function useResendCountdown(deadline: number): number {
  const [now, setNow] = useState(Date.now);
  const active = otpResendSeconds(deadline, now) > 0;
  useEffect(() => {
    const refresh = () => setNow(Date.now());
    refresh();
    if (!active || deadline <= Date.now()) return;
    const timer = setInterval(refresh, 1000);
    const subscription = AppState.addEventListener('change', refresh);
    return () => { clearInterval(timer); subscription.remove(); };
  }, [deadline, active]);
  return otpResendSeconds(deadline, now);
}
