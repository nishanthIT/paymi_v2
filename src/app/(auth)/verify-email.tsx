import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import Animated, { FadeInUp } from 'react-native-reanimated';
import { SafeAreaView } from 'react-native-safe-area-context';

import { PrimaryButton } from '@/components/ui/primary-button';
import { ErrorBanner } from '@/components/ui/text-field';
import { BorderRadius, Colors, Shadows, Spacing, Typography } from '@/constants/theme';
import { useAuth } from '@/contexts/AuthContext';
import { OtpInput } from '@/features/auth/components/otp-input';
import {
  clearPendingRegistration,
  getPendingRegistration,
  updatePendingRegistrationDelivery,
} from '@/features/auth/pending-registration';
import { useResendCountdown } from '@/features/auth/use-resend-countdown';
import authService from '@/services/authService';

export default function VerifyEmailScreen() {
  const { register } = useAuth();
  const router = useRouter();
  const pending = getPendingRegistration();
  const requestInFlight = useRef(false);

  const [code, setCode] = useState('');
  const [serverError, setServerError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isResending, setIsResending] = useState(false);
  const [resendAt, setResendAt] = useState(pending?.resendAt ?? 0);
  const resendIn = useResendCountdown(resendAt);

  // If someone lands here without pending details, send them back.
  useEffect(() => {
    if (!pending) {
      router.replace('/register');
    }
  }, [pending, router]);

  const handleVerify = useCallback(
    async (otp: string) => {
      if (!pending || !/^\d{6}$/.test(otp) || requestInFlight.current) return;
      requestInFlight.current = true;
      Keyboard.dismiss();
      setServerError(null);
      setIsSubmitting(true);
      try {
        const { resendAt: _resendAt, ...details } = pending;
        await register({ ...details, otp });
        clearPendingRegistration();
        // Navigation is handled by the protected route guards.
      } catch (error: any) {
        setServerError(error?.message ?? 'Verification failed. Please try again.');
        setCode('');
      } finally {
        requestInFlight.current = false;
        setIsSubmitting(false);
      }
    },
    [pending, register]
  );

  const handleResend = async () => {
    if (!pending || resendIn > 0 || requestInFlight.current) return;
    requestInFlight.current = true;
    setServerError(null);
    setIsResending(true);
    try {
      const { resendAt: _resendAt, ...details } = pending;
      const response = await authService.sendRegisterOtp(details);
      setCode('');
      setResendAt(updatePendingRegistrationDelivery(response));
    } catch (error: any) {
      setServerError(error?.message ?? 'Could not resend the code. Please try again.');
    } finally {
      requestInFlight.current = false;
      setIsResending(false);
    }
  };

  if (!pending) return null;

  return (
    <SafeAreaView style={styles.safeArea} edges={['top']}>
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          <Animated.View entering={FadeInUp.duration(500)}>
            <TouchableOpacity
              style={styles.backButton}
              onPress={() => router.back()}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="Go back"
            >
              <Ionicons name="chevron-back" size={24} color={Colors.light.text} />
            </TouchableOpacity>

            <View style={styles.iconBadge}>
              <Ionicons name="mail-open-outline" size={30} color={Colors.light.primary} />
            </View>

            <Text style={styles.title}>Check your email</Text>
            <Text style={styles.subtitle}>
              Check the inbox and spam folder for{'\n'}
              <Text style={styles.emailText}>{pending.email}</Text>
              {'\n'}Enter the 6-digit code to create your account. If this email already has an account, follow the sign-in instructions in the email.
            </Text>
          </Animated.View>

          <View style={styles.card}>
            {serverError && <ErrorBanner message={serverError} />}

            <OtpInput
              value={code}
              onChange={(next) => {
                setCode(next);
                if (serverError) setServerError(null);
              }}
              onComplete={handleVerify}
              disabled={isSubmitting || isResending}
              error={Boolean(serverError)}
            />

            <PrimaryButton
              title="Verify & Create Account"
              onPress={() => handleVerify(code)}
              loading={isSubmitting}
              disabled={code.length !== 6 || isResending}
              style={styles.submitButton}
            />

            <View style={styles.resendRow}>
              {resendIn > 0 ? (
                <Text style={styles.resendHint}>
                  Resend code in {resendIn}s
                </Text>
              ) : (
                <TouchableOpacity onPress={handleResend} disabled={isResending || isSubmitting} hitSlop={8}>
                  <Text style={styles.resendLink}>
                    {isResending ? 'Sending…' : 'Resend code'}
                  </Text>
                </TouchableOpacity>
              )}
            </View>
          </View>

          <TouchableOpacity
            style={styles.changeEmail}
            onPress={() => router.back()}
            hitSlop={8}
          >
            <Text style={styles.changeEmailText}>Wrong email? Go back and edit</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.changeEmail}
            onPress={() => { clearPendingRegistration(); router.replace('/login'); }}
            disabled={isSubmitting || isResending}
            hitSlop={8}
          >
            <Text style={styles.changeEmailText}>Already registered? Sign in</Text>
          </TouchableOpacity>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: Colors.light.background,
  },
  flex: {
    flex: 1,
  },
  scrollContent: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.xl,
  },
  backButton: {
    width: 40,
    height: 40,
    borderRadius: BorderRadius.md,
    backgroundColor: Colors.light.backgroundCard,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: Colors.light.border,
    marginBottom: Spacing.lg,
  },
  iconBadge: {
    width: 64,
    height: 64,
    borderRadius: BorderRadius.xl,
    backgroundColor: Colors.light.backgroundCard,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: Colors.light.border,
    marginBottom: Spacing.md,
    ...Shadows.sm,
  },
  title: {
    ...Typography.h2,
    color: Colors.light.text,
    marginBottom: Spacing.xs,
  },
  subtitle: {
    ...Typography.body,
    color: Colors.light.textSecondary,
    marginBottom: Spacing.lg,
    lineHeight: 22,
  },
  emailText: {
    ...Typography.bodyBold,
    color: Colors.light.text,
  },
  card: {
    backgroundColor: Colors.light.backgroundCard,
    borderRadius: BorderRadius.xl,
    padding: Spacing.lg,
    borderWidth: 1,
    borderColor: Colors.light.border,
    ...Shadows.sm,
  },
  submitButton: {
    marginTop: Spacing.lg,
  },
  resendRow: {
    alignItems: 'center',
    marginTop: Spacing.md,
  },
  resendHint: {
    ...Typography.bodySmall,
    color: Colors.light.textSecondary,
  },
  resendLink: {
    ...Typography.bodyBold,
    color: Colors.light.primary,
  },
  changeEmail: {
    alignItems: 'center',
    marginTop: Spacing.lg,
  },
  changeEmailText: {
    ...Typography.bodySmall,
    color: Colors.light.textSecondary,
    textDecorationLine: 'underline',
  },
});
