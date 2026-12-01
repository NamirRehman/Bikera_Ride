# Bikera Mobile

A React Native mobile app for Bikera - track bike rides, earn rewards, compete with friends, and stake tokens.

## Features

- 🚴 **Ride Tracking**: GPS-powered bike ride tracking with real-time stats
- 👥 **Groups**: Join competitive ride pools with friends
- 🏆 **Leaderboard**: Compete globally and see rankings
- 💰 **Staking**: Stake iMERA tokens for rewards
- 🌉 **Bridge**: Transfer tokens between ICP and Solana
- 👥 **Friends**: Connect and compete with other riders
- 📊 **Analytics**: Detailed ride history and statistics
- 🌙 **Dark Mode**: Automatic theme switching

## iOS privacy build check

Ride uses location for cycling features and validation. Its app privacy manifest
declares `NSPrivacyTracking: false` and no tracking domains. The final iOS config
plugin removes obsolete `NSUserTrackingUsageDescription` and markdown ATT purpose
strings during prebuild. Location permission descriptions remain in place.

Run `npm run check:ios-privacy` to verify the generated iOS Info.plist without
creating native project files. `node scripts/check-ios-privacy.cjs --with-legacy-entry`
also verifies that the configured plugin chain removes stale tracking entries.
Use `npm run build:ios` for a checked production build; the existing EAS production
profile increments its build number automatically.

An uploaded App Store binary cannot be changed by this source update or an OTA
update. Upload and select a new native iOS build, and verify its final app Info.plist
before resubmission. These checks validate prebuild output, not a downloaded IPA.

In App Store Connect, set Coarse Location and Precise Location to **App Functionality**,
**Linked to the user** where account-associated ride data is retained, and **not used
for tracking**, provided backend and service-provider practices also match. Publish
those privacy answers separately; app configuration cannot edit the listing.

This privacy change does not provide the full demo access Apple separately requested.
If advertising tracking is added later, implement consent and update both the native
privacy configuration and store declarations before shipping it.

## Ride history

History reads the signed rider's completed account sessions, legacy validator
routes, saved account summaries, and this device's ride files. A completed session
does not have to wait for validation or XP to appear. Local files are linked to
the account session receipt so a shared ride appears once. XP comes from recorded
transactions, not a distance estimate. Each source retains cached rows on a failed
refresh, and saving a ride invalidates History even while that screen is closed.

Private rides recorded in BikApp remain in that browser. To see one on a phone,
use **History → Ride files → Save summary to account** in BikApp, or choose account
sharing when recording. A summary syncs the date, time and distance; it does not
upload the private GPS file or earn XP. Both devices must use the same Bikera account.

Run `npm run test:ride-integrations` and `npm run typecheck`. On a device, verify:

1. Open History, record a shared ride, stop it, and return to History immediately.
   It should appear once before rewards are processed, including after relaunch.
2. Record a private ride. It should appear as **On this device**, remain available
   offline, and stay out of another account's history on the same phone.
3. Save a private browser ride's summary to the account in BikApp, then pull down
   to refresh mobile History. Check the distance and Week/Month/Year filters.
4. Disconnect the network and refresh. Existing rows should remain visible with
   a retry message; reconnect and refresh again to recover.

## Getting Started

### Prerequisites

- Node.js 18+
- npm or yarn
- Expo CLI: `npm install -g @expo/cli`
- For Android: Android Studio or Android SDK
- For iOS: macOS with Xcode (optional)

### Installation

1. Install dependencies:
```bash
cd bikera_mobile
npm install
```

2. Install EAS CLI for builds (optional):
```bash
npm install -g eas-cli
```

### Running the App

#### Development Mode (Expo Go)

```bash
# Start development server
npm start

# Or directly for specific platform
npm run android    # Android
npm run ios        # iOS (macOS only)
npm run web        # Web browser
```

This will start the Expo development server. Use:
- **Expo Go app** on your phone to scan QR code
- **Android Emulator** or **iOS Simulator**
- **Web browser** for web version

#### Native Builds (Production)

For production builds, use EAS Build:

```bash
# Install EAS CLI
npm install -g eas-cli

# Login to Expo
eas login

# Configure project (first time only)
eas build:configure

# Build for development (with dev client)
eas build --profile development --platform android
eas build --profile development --platform ios

# Build for preview (internal testing)
eas build --profile preview --platform android
eas build --profile preview --platform ios

# Build for production
eas build --profile production --platform android
eas build --profile production --platform ios
```

### App Structure

```
src/
├── components/          # Reusable UI components
│   ├── BikeraBackground.tsx
│   ├── Card.tsx
│   ├── PrimaryButton.tsx
│   ├── Screen.tsx
│   └── SectionHeader.tsx
├── contexts/            # React contexts
│   ├── AuthContext.tsx
│   └── ThemeContext.tsx
├── navigation/          # Navigation configuration
│   ├── RootNavigator.tsx
│   ├── AppTabs.tsx
│   └── types.ts
├── screens/             # App screens
│   ├── LandingScreen.tsx
│   ├── DashboardScreen.tsx
│   ├── TrackScreen.tsx
│   ├── GroupsScreen.tsx
│   ├── HistoryScreen.tsx
│   ├── LeaderboardScreen.tsx
│   ├── FriendsScreen.tsx
│   ├── BridgeScreen.tsx
│   ├── StakingScreen.tsx
│   └── ProfileScreen.tsx
├── theme/               # Theming
│   ├── ThemeContext.tsx
│   └── tokens.ts
└── styles.css           # Global styles
```

### Platform-Specific Setup

#### Android

1. Install Android Studio
2. Set up Android SDK (API 34+ recommended)
3. Create AVD (Android Virtual Device) or use physical device
4. Enable USB debugging for physical devices

#### iOS (macOS only)

1. Install Xcode 13.4+
2. Install iOS Simulator
3. Set up development certificates (for physical devices)

#### Web

1. No additional setup required
2. Runs in any modern web browser
3. GPS/location features may be limited in web version

### Permissions

The app requires the following permissions:

- **Location**: For GPS ride tracking and route validation
- **Camera**: For profile pictures and ride validation photos
- **Storage**: To save ride data and cache images
- **Notifications**: For ride reminders and achievement alerts

### Environment Variables

Create a `.env` file in the root directory:

```env
EXPO_PUBLIC_API_URL=https://your-api-endpoint.com
EXPO_PUBLIC_ICP_CANISTER_ID=your-canister-id
EXPO_PUBLIC_SOLANA_RPC_URL=https://api.mainnet-beta.solana.com
```

### Testing

#### Running Tests

```bash
npm test
```

#### E2E Testing (Future)

```bash
npm run test:e2e
```

### Deployment

#### EAS Submit (App Stores)

After building production apps:

```bash
# Submit to Google Play
eas submit --platform android

# Submit to App Store (requires Apple Developer account)
eas submit --platform ios
```

### Troubleshooting

#### Common Issues

1. **Metro bundler issues**:
   ```bash
   npm start --clear
   ```

2. **Android build fails**:
   - Ensure Android SDK is properly configured
   - Check that `android/` folder exists (run `expo prebuild`)

3. **iOS build fails**:
   - Ensure Xcode is installed and configured
   - Check iOS Simulator is available

4. **Location permissions**:
   - Grant location permissions in device settings
   - For Android, enable "Allow all the time" for background tracking

#### Clearing Cache

```bash
# Clear Expo cache
expo start --clear

# Clear npm cache
npm cache clean --force

# Clear Metro bundler cache
npx react-native start --reset-cache
```

### Contributing

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Run tests
5. Submit a pull request

### License

This project is licensed under the MIT License.

### Support

For support, please contact the development team or create an issue in the repository.
