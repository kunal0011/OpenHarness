/**
 * Optional macOS notarization hook for electron-builder (`afterSign`).
 * Automatically no-ops for local unsigned beta builds when APPLE_ID /
 * APPLE_APP_SPECIFIC_PASSWORD / APPLE_TEAM_ID are not set.
 */
exports.default = async function notarizeApp(context) {
  if (context.electronPlatformName !== "darwin") {
    return;
  }
  const appleId = process.env.APPLE_ID;
  const appleIdPassword = process.env.APPLE_APP_SPECIFIC_PASSWORD;
  const teamId = process.env.APPLE_TEAM_ID;
  if (!appleId || !appleIdPassword || !teamId) {
    console.log(
      "[notarize] Skipping macOS notarization (APPLE_ID / APPLE_APP_SPECIFIC_PASSWORD / APPLE_TEAM_ID not set).",
    );
    return;
  }

  let notarize;
  try {
    ({ notarize } = require("@electron/notarize"));
  } catch {
    console.warn(
      "[notarize] @electron/notarize is not installed; install it in CI to enable notarization.",
    );
    return;
  }

  const appName = context.packager.appInfo.productFilename;
  const appPath = `${context.appOutDir}/${appName}.app`;
  console.log(`[notarize] Submitting ${appPath} for Apple notarization...`);
  await notarize({
    appBundleId: "dev.harness.desktop",
    appPath,
    appleId,
    appleIdPassword,
    teamId,
  });
  console.log("[notarize] Notarization complete.");
};
