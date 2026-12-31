---
title: How to change your password or replace your authenticator
audience: public
route: #/account
group: Billing, accounts, and settings
who: For teammates checking their profile or updating how they sign in to freeDMS.
deploy: 2026-10
related: invite-your-team, getting-started
---
## Check your sign-in options

1. Under Workspace, choose Account.
2. On a pilot account, check your name, email, workspace and role under Profile.
   ![Profile and the Authenticator required message for a sign-in mode without account changes](img/account-security-unavailable.png)

If you see “Password and authenticator changes are not available in this sign-in mode,” contact the pilot operator for help. If account settings could not be loaded, try reopening Account or contact the pilot operator.

If you see MFA Disabled or MFA Enabled, skip to [Local sign-in](#local-sign-in).

## Change your pilot password

Use these steps if you see Change password.

1. Enter your Current password.
   ![Change password form with fields for the current password, new password and confirmation](img/account-security-password.png)
2. Enter your New password.
3. Type it again in Confirm new password.
4. Choose Change password. Look for “Password changed.”

## Set up or replace your pilot authenticator

Pilot sign-in requires a password and an authenticator code. If you lose your authenticator, contact the pilot operator. You need a valid session to replace it here. Pilot accounts have no recovery codes.

1. Under Authenticator, choose Enroll authenticator if the status is Not set. If it’s Enabled, choose Replace authenticator.
   ![Not set with Enroll authenticator](img/account-security-enroll.png)
   ![Enabled with Replace authenticator](img/account-security-replace.png)
2. Scan the QR code with your authenticator app. You can also enter the setup key by hand. It appears only during setup.
3. Enter the six-digit code from the app in Authenticator code.
   ![Authenticator code field and Verify authenticator button](img/account-security-verify.png)
4. Choose Verify authenticator. Verification completes the replacement.

## Local sign-in

Local workspaces start with multi-factor authentication (MFA) off. The local Account page has no password form.

1. If you see MFA Disabled, choose Set up MFA.
   ![Local Account page showing MFA Disabled and Set up MFA](img/account-security-local.png)
2. Enter the displayed secret in your authenticator app.
3. Enter the six-digit Authenticator code in freeDMS.
4. Choose Enable MFA.
5. Save your recovery codes privately. Each works once and the list appears only once.
6. Choose Done.
