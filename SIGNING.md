# Signing the Windows installer (SignPath Foundation)

An unsigned installer is stopped by Windows SmartScreen and by many antivirus programs, and
the app cannot update itself quietly. SignPath Foundation signs open-source projects for free;
the signature says "SignPath Foundation" (the project's own name is in the file's details).

This repository is set up for it: `.github/workflows/build.yml` builds the installers here,
in the open, and hands the Windows one to SignPath when the project is approved.

## Applying

1. Read the current conditions on [signpath.org](https://signpath.org) (they change; at the time
   of writing: an OSI-approved license, a public repository, builds in a CI service such as
   GitHub Actions, and a project that is maintained).
2. Apply for the project `freequest/fgl-app` with the link to this repository and to
   [forevergearlab.com/companion.html](https://forevergearlab.com/companion.html).
3. When approved, SignPath gives an organization id, a project slug and a signing policy slug,
   and an API token. In this repository's Settings → Secrets and variables → Actions add:
   - secret `SIGNPATH_API_TOKEN`
   - variables `SIGNPATH_ORGANIZATION_ID`, `SIGNPATH_PROJECT_SLUG`, `SIGNPATH_SIGNING_POLICY_SLUG`
4. Run the build workflow: its `sign-windows` job sends the installer and keeps the signed one
   as the artifact `windows-signed`.

## macOS

Apple has no free route: signing and notarizing need an Apple Developer account (99 USD a year).
