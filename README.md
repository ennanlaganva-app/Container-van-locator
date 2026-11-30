# Container Van Locator

Container Van Locator is a static web app for recording, finding, and moving container vans in the PSACC yard. It runs in a desktop or mobile browser and can be installed as a Progressive Web App (PWA). GitHub Pages serves the app; Firebase Authentication and Cloud Firestore provide shared accounts and yard data after sign-in.

## What it is

The app keeps a digital yard list with each van's manifest details, status, bay, block, stack, and level. It is intended for Operations Clerks who maintain loading guides, Field Operators who locate and handle vans, Management who review activity, and Administrators who manage team roles. The startup screen requires users to sign in with an account that has an assigned role before it opens the shared yard.

## Features

- **Dashboard:** summary cards for New imports, Master list, Yard received, Yard bypassed, CY Stripped, and Withdrawn. Open a card to filter its list by date, vessel, voyage, van number, or consignee. Operations Clerks and Administrators can import Excel, CSV, TSV, and loading-guide photos (JPG, PNG, WEBP).
- **Guide import:** spreadsheet rows or photo review can add and refresh van manifests. Multiple consignee names for a van are combined and marked LCL. A matching guide refreshes manifest details while retaining the existing yard location and status, except a returned withdrawn van is reset for a new arrival.
- **Yard view:** inspect bays and blocks, see vans in their numbered stack positions, assign an open spot, move a van, and update an eligible status.
- **Finder:** search van numbers and consignee names with the in-app number and QWERTY letter pads. Results show location, status, picking-tag details, and a stack visualization; users with edit access can change the location or status.
- **Quick shift:** move a van from its current block to another block and choose the destination stack spot.
- **Add vans:** enter opening yard inventory by van identifier and exact bay, block, stack, and level. Existing matching records are updated rather than duplicated. Signed-in Field Operators can place a van without changing manifest fields; an Administrator can enter manifest fields on this page, while an Operations Clerk can add them later through guide import.
- **History:** review time-stamped arrivals, moves, withdrawals, bypasses, and status changes.
- **Picking tags:** open and print a van picking tag for yard work.
- **Backups:** Operations Clerks and Administrators can download a JSON backup; only Administrators can restore one into the shared yard. Backup files include manifest and location details.
- **App guide and User management:** the guide walks through the yard workflow; Administrators can assign roles to registered team accounts.
- **Android installation:** open the site in Chrome and choose **Install app** or **Add to Home screen**. Desktop browsers may also offer app installation.

## Roles and permissions

Roles are stored in `userRoles/{uid}.role`. An account must sign in and be assigned a role before it can read shared yard data.

| Role | Main access |
| --- | --- |
| Operations Clerk (`operations-clerk`) | Read yard and manifest data; upload and refresh loading guides; maintain manifest details. Yard moves and operational statuses are reserved for Field Operators and Administrators. |
| Field Operator (`field-operator`) | Read yard and manifest details, assign and move vans, add opening stock, and update yard statuses. Cannot upload guides or change manifest details. |
| Management (`management`) | Read-only access to shared manifests, yard records, and history. |
| Administrator (`administrator`) | Use the app and User management to assign roles. Firestore still validates each record change against the role rules. |
| Disabled / no role | Can sign in, but cannot read or change shared yard data. |

The app requires an account with an assigned role before it opens the yard workspace. A new account can sign in but cannot view shared data until an Administrator assigns a role. Creating an account does not grant access. The app may send a verification email, but email verification is not currently required for access.

On a device that contains an older signed-out yard list, the app moves that list into a local recovery copy and keeps it hidden from the shared workspace. It is never uploaded automatically. After an Operations Clerk or Administrator signs in, the app offers to download, merge, or discard that older copy. Field Operators and Management can continue to the shared yard while the old copy remains preserved for a Clerk or Administrator to handle. If the user signs out, the shared yard is hidden again.

Team accounts appear in **User management** after they have signed in once. The first Administrator must be provisioned by the Firebase project owner. After that, an Administrator can assign or change roles in the app; the change takes effect on the user's next sign-in or sync refresh.

## Yard layout and numbering

The layout is defined by `SECTION_CONFIG`, `blockCapacity()`, and `positionNumber()` in `index.html`:

| Yard section | Blocks | Stack heights per block | Capacity |
| --- | ---: | --- | ---: |
| Bay A | 11 | 4 / 4 / 4 / 3 | 165 |
| Bay B | 12 | 4 / 4 / 4 / 3 | 180 |
| Bay C | 7 | 4 / 4 / 4 / 3 | 105 |
| Bay D Front | 5 | 4 / 4 | 40 |
| Bay D Back | 5 | 4 / 4 / 4 | 60 |
| Bay E Front | 7 | 4 / 4 / 4 | 84 |
| Bay E Back | 7 | 4 / 4 / 4 | 84 |
| **Total** | **54 block faces** |  | **718 van slots** |

Position numbers start at the **front stack's highest level**, continue downward to level 1, then move stack by stack toward the rear. Empty spots are skipped, so position numbers can change when vans move or leave the active yard. Stack and level are the stable physical coordinates; use them alongside the displayed position number.

## Data and synchronization

### Local device copy and recovery

The app keeps a browser copy in `localStorage` under `container-van-locator-v1`, plus a separate cached copy for each signed-in Firebase UID. A device can use a previously role-checked account's cached yard while offline; pending changes stay on that device until Firebase is reachable. The app does not offer the yard workspace while signed out. Older data from before the sign-in gate is placed in a separate recovery copy and is not merged or uploaded without a deliberate Operations Clerk/Administrator action.

### Firebase workspace
Email and password sign-in is provided by Firebase Authentication. Cloud Firestore stores the shared records:

- `sharedYardRecords` contains the operational/base van record. Consignee, load type, vessel, and voyage are excluded.
- `sharedYardManifests` contains those private manifest fields and is readable by each assigned team role; only Operations Clerks and Administrators can write it.
- `sharedYardHistory` contains history events without consignee, load type, vessel, or voyage.
- `userRoles` stores each account's role.
- `teamMembers` stores the email/profile information used by in-app User management.

The `safeRecordVersion` and `safeHistoryVersion` markers identify validated, sanitized documents for Field Operator and Management list queries. Operations Clerks and Administrators can read older unmarked data so the app can move legacy manifest details into the private manifest collection and mark cleaned records/history. Until that migration succeeds, lower-role filtered views will not include unmarked legacy documents. Do not publish new Firestore read rules before reviewing the rules and testing role access.

To check the live data, sign in to the app as an Operations Clerk or Administrator, open the browser developer console, and run `await window.yardFirebase.auditLegacyData()`. It returns the total records/history checked plus IDs still needing migration; it does not print consignee values. Cleanup runs on sign-in and again when that user taps **Account → Sync now**. Repeat the audit until both migration lists are empty. If some IDs remain, the app console logs the rejected collection and IDs; inspect those records for fields outside the current schema before retrying. This audit reads Firestore, and the cleanup action writes sanitized records/history, so start with a current JSON backup.

Cloud syncing and the initial account-role check require an internet connection. After the role is confirmed once on a device, the app can show that account's cached copy while offline and reconcile when connectivity returns. The sync uses record timestamps to resolve local and remote copies; avoid editing the same van from multiple devices at the same time. Keep a JSON backup before major imports or role/rules changes.

Each sign-in currently performs full reads of the role-visible records and history queries, then starts live listeners that load those query results again. History is not currently capped or paginated. Repeated sign-ins, manual syncs, and large histories can use Firestore reads quickly; avoid repeated sync attempts while the project is at its daily quota. A lower-read incremental/cursor-based design still needs to be implemented and verified.

If Firestore rejects a write, the app reports the count and collection, logs the affected record IDs in the browser console, and still shares other permitted changes. The rejected copy remains on the device. To avoid repeated pop-up messages, the same unchanged rejected value is paused until it is edited or **Account → Sync now** is used after the permission issue is fixed.

## Setup

1. Create a Firebase project and a **Web app** to obtain the Firebase web configuration used in `firebase-sync.js`.
2. In Firebase Authentication, enable **Email/Password** sign-in.
3. Add the GitHub Pages domain `ennanlaganva-app.github.io` to Authentication's authorized domains.
4. Create Cloud Firestore and publish the repository's `firestore.rules` after reviewing and testing them.
5. Sign up and sign in with the account that will be the first Administrator. In Firestore, create `userRoles/{that user's Firebase Auth UID}` with the string field `role` set to `administrator`.
6. Reload the app and confirm that the account shows Administrator access. Use **User management** to assign the other registered team accounts.

The Firebase web configuration is visible to browser users by design; Firestore rules and Authentication provide access control. Do not put passwords or service-account credentials in this static repository.

## Optional Firebase App Check

App Check is not enabled in this version because it needs a real reCAPTCHA site key and a staged rollout. App Check helps reject requests from unregistered clients; it complements Authentication and Firestore role rules and does not assign team roles.

1. In the reCAPTCHA Admin Console, create a reCAPTCHA v3 site for `ennanlaganva-app.github.io`. Keep the **site key** for the browser code and the **secret key** for the Firebase console only. For localhost development, use Firebase App Check's debug provider instead of adding localhost to the production reCAPTCHA site.
2. In Firebase Console, open **Security → App Check → Apps**, register the existing web app with reCAPTCHA v3, and enter the secret key when prompted.
3. After replacing `YOUR_RECAPTCHA_V3_SITE_KEY` below, add the import to `firebase-sync.js` and initialize App Check immediately after the existing `initializeApp()` line and before `getAuth()` or `getFirestore()`. This shows the required order; keep only one declaration of each variable:

   ```js
   import { initializeAppCheck, ReCaptchaV3Provider } from 'https://www.gstatic.com/firebasejs/13.1.0/firebase-app-check.js';

   const app = initializeApp(firebaseConfig);
   const appCheck = initializeAppCheck(app, {
     provider: new ReCaptchaV3Provider('YOUR_RECAPTCHA_V3_SITE_KEY'),
     isTokenAutoRefreshEnabled: true
   });
   const auth = getAuth(app);
   const db = getFirestore(app);
   ```

4. Deploy the updated client but leave App Check enforcement off. Let the team use both browser and installed app, then review **Security → App Check** request metrics for Firestore and Authentication.
5. Once real requests from the updated app are verified and no legitimate device is missing, enforce Firestore first and check the app on each device. Enforce Authentication only after every device has loaded the App Check-enabled client; an older installed copy could otherwise be blocked from signing in. Firebase says enforcement rejects unverified requests and may take up to 15 minutes to take effect.
6. In Firebase Authentication settings, keep only domains you use (the GitHub Pages host and `localhost` for development), and consider enabling email-enumeration protection. This changes some sign-in error messages, so keep the app's messages generic.

Email verification before role assignment is a separate optional change. It is not enforced here: the current sign-in flow creates a team profile immediately, so adding a verified-email rule alone would block the app before it can show a useful verification message. Add a verification flow and test it before tightening that rule.

## Deploy

The workflow at `.github/workflows/deploy.yml` deploys when a commit reaches `main` or when run manually. In GitHub repository settings, Pages must use **GitHub Actions** as its source.

The workflow stages only the original app's website files, then replaces `__BUILD_ID__` in the staged `index.html` and `sw.js` with the first eight characters of the commit SHA. The SHA appears in the app's Firebase module URL and service-worker cache name, so a changed deployment gets a fresh shell cache. The separate Quick Move edition is not included in this deployment. `firestore.rules`, this README, tests, and workflow files are not copied to the published site.

When reviewing cache updates, confirm the source token is still present in both `index.html` references (Firebase module and service-worker registration) and in `sw.js` (cache name and cached Firebase module URL). The workflow stamps all four automatically. Add any new offline shell asset to the copy list and `SHELL_FILES`.

The maskable Android icon is a 512 × 512 yellow tile with the existing PSACC container-truck mark scaled inward. Preview it in the [Maskable.app editor](https://maskable.app/editor). After deployment, install or update the site on Android and check that the truck and PSACC lettering stay inside the launcher crop.

For local previews, the literal `__BUILD_ID__` is a harmless URL cache-buster. Since local builds share that placeholder cache name, clear the site's service-worker/cache storage in browser developer tools if a local preview appears stale.

### Firestore Rules Emulator checks

The isolated checks in `tests/firestore-rules/` exercise list reads and writes as signed-out, no-role, disabled, Operations Clerk, Field Operator, Management, and Administrator users. They use the Firestore Emulator with a demo project ID and do not contact the live project. With Node.js installed, open a terminal in `tests/firestore-rules/`, run `npm install`, then run `npm test`. Firebase CLI may download the emulator the first time; Java is required to run it. The expected role matrix is encoded in `rules.test.mjs`.

## Backup and sharing

- **JSON backup:** Operations Clerks and Administrators can use the Dashboard's **Backup** button. Only Administrators can use **Restore backup**. A backup includes van, history, manifest, and location data; store it securely and keep a second copy in a separate location.
- **Cloud sync:** sign in with an assigned account on each device. All assigned accounts use the same shared yard. Older local data is not reconciled automatically: it is preserved separately and must be deliberately merged by an Operations Clerk or Administrator. Public snapshot links are no longer supported; old `#share=` links are ignored.

## Known limitations

- GitHub Pages is a static host; shared accounts and data are provided by Firebase. There is no custom server or live connection to a port, gate, or yard-management system.
- Firebase rules and client code both enforce role workflows. This is not a fine-grained per-van permission system.
- The automatic 72-hour bypass check runs only while the app is open on Field Operator or Administrator devices.
- CSV and TSV parsing is built into the app. Excel reading and photo OCR load browser libraries from external CDNs, so those imports need internet access unless the libraries are already cached.
- Photo extraction is not guaranteed to read every character correctly. Review and correct the imported van number and consignee before saving.
- After sign-out, the user must connect to Firebase and sign in again before the shared yard can be opened. Offline access is limited to a previously role-checked account on that device and uses its last cached role until connectivity returns.
- Firebase usage can incur charges if the project exceeds its current no-cost quotas; review Firebase usage and billing in the project.
